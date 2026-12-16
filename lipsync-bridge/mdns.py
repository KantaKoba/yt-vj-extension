"""A fixed name for the phone link: ytvj-<key>.local (docs/phone-link.md).

The PC's IP address changes from one network to the next (home, a venue,
a tethered phone), and the URL put into the phone's macro had to change
with it. With this, the phone asks the local network "who is
ytvj-<key>.local?" (multicast DNS, RFC 6762; Android's resolver does this
for names ending in .local) and the bridge answers with the address the
phone can reach it at, so the URL stays the same everywhere.

Only that one name is answered (A records; AAAA questions get "no IPv6
address" so the phone does not wait for one). Nothing else is announced.
Runs only while the phone link is on. What reaches it is counted and
shown in the console (where a failing link breaks: the PC's firewall, the
Wi-Fi, or the phone).
"""
import asyncio
import socket
import struct

GROUP = "224.0.0.251"
PORT = 5353
TTL = 120
T_A, T_AAAA, T_NSEC, T_ANY = 1, 28, 47, 255


def host_name(key):
    return f"ytvj-{key}.local"


def _read_name(data, off):
    labels, jumps, end = [], 0, None
    while True:
        if off >= len(data):
            raise ValueError("name")
        n = data[off]
        if n == 0:
            off += 1
            break
        if n & 0xC0 == 0xC0:
            if off + 1 >= len(data) or jumps > 20:
                raise ValueError("pointer")
            if end is None:
                end = off + 2
            off = ((n & 0x3F) << 8) | data[off + 1]
            jumps += 1
            continue
        labels.append(data[off + 1:off + 1 + n].decode("utf-8", "replace"))
        off += 1 + n
    return ".".join(labels).lower(), (end if end is not None else off)


def parse_query(data):
    """(id, [(name, qtype, unicast_wanted)]) of a query, or None."""
    if len(data) < 12:
        return None
    qid, flags, qd = struct.unpack("!HHH", data[:6])
    if flags & 0x8000:              # a response, not a question
        return None
    off, out = 12, []
    try:
        for _ in range(min(qd, 32)):
            name, off = _read_name(data, off)
            qtype, qclass = struct.unpack("!HH", data[off:off + 4])
            off += 4
            out.append((name, qtype, bool(qclass & 0x8000)))
    except (ValueError, struct.error):
        return None
    return qid, out


def _name(name):
    return b"".join(bytes([len(p)]) + p for p in (x.encode() for x in name.split(".")) if p) + b"\0"


def response(name, qtype, ip, qid=0, legacy=False):
    """The answer packet: an A record with `ip`, or for an AAAA question a
    NSEC saying only A exists. `legacy` (a plain DNS client asking from
    another port): repeat the question and id, no cache-flush bit."""
    n = _name(name)
    cls = 1 if legacy else 0x8001
    if qtype == T_AAAA:
        rr = n + struct.pack("!HHIH", T_NSEC, cls, TTL, len(n) + 3) + n + b"\x00\x01\x40"
    else:
        rr = n + struct.pack("!HHIH", T_A, cls, TTL, 4) + socket.inet_aton(ip)
    head = struct.pack("!HHHHHH", qid if legacy else 0, 0x8400, 1 if legacy else 0, 1, 0, 0)
    q = n + struct.pack("!HH", qtype, 1) if legacy else b""
    return head + q + rr


def local_ip_for(addr):
    """This PC's address on the way to `addr` (no packet is sent)."""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect((addr, 9))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return None


class Responder(asyncio.DatagramProtocol):
    """Answers questions for `name`. addresses() gives the LAN addresses
    whose networks are joined (checked again every few seconds: the PC
    may move to another Wi-Fi while the bridge runs)."""
    def __init__(self, name, addresses, port=PORT, group=GROUP, on_answer=None):
        self.name = name.lower()
        self.addresses = addresses
        self.port, self.group = port, group
        self.transport = None
        self.joined = set()
        self.error = None
        # for finding out where it breaks: `seen` counts every multicast DNS
        # packet that reaches the bridge (other devices send them all the
        # time), `answered` the questions for our name
        self.seen = 0
        self.answered = 0
        self.on_answer = on_answer
        self._task = None

    async def start(self):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        try:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, "SO_REUSEPORT"):
                try:
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                except OSError:
                    pass
            s.bind(("", self.port))
            s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
            s.setblocking(False)
        except OSError as e:
            s.close()
            self.error = f"{type(e).__name__}: {e}"
            return False
        self._sock = s
        self.transport, _ = await asyncio.get_running_loop().create_datagram_endpoint(lambda: self, sock=s)
        self._join()
        self._task = asyncio.create_task(self._watch())
        return True

    def _join(self):
        for ip in self.addresses():
            if ip in self.joined:
                continue
            try:
                self._sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(self.group) + socket.inet_aton(ip))
            except OSError:
                pass                     # already joined, or the network is gone
            self.joined.add(ip)
            self._announce(ip)

    def _announce(self, ip):
        try:
            self._sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(ip))
            self.transport.sendto(response(self.name, T_A, ip), (self.group, self.port))
        except OSError:
            pass

    async def _watch(self):
        while True:
            await asyncio.sleep(5)
            self._join()

    def stop(self):
        if self._task:
            self._task.cancel()
            self._task = None
        if self.transport:
            self.transport.close()
            self.transport = None

    def datagram_received(self, data, addr):
        self.seen += 1
        q = parse_query(data)
        if not q:
            return
        qid, questions = q
        for name, qtype, unicast in questions:
            if name != self.name or qtype not in (T_A, T_AAAA, T_ANY):
                continue
            ip = local_ip_for(addr[0])
            if not ip:
                continue
            legacy = addr[1] != self.port
            try:
                if legacy or unicast:
                    self.transport.sendto(response(self.name, qtype, ip, qid, legacy), addr)
                else:
                    self._sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(ip))
                    self.transport.sendto(response(self.name, qtype, ip), (self.group, self.port))
                self.answered += 1
                if self.on_answer:
                    self.on_answer(addr[0], ip)
            except OSError as e:
                self.error = f"{type(e).__name__}: {e}"
