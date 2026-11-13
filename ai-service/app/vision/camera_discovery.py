"""Descoberta automatica de cameras IP.

Le uma lista de cameras (IP + nome) e credenciais candidatas de um JSON local
(nao versionado). A cada ciclo verifica quem respondeu na porta RTSP; para
cada camera nova descobre o caminho RTSP e a senha corretos (RTSP DESCRIBE com
Basic/Digest e, se nada servir, ONVIF GetStreamUri) e entrega a URL para o
callback `on_found`, que salva a fonte e inicia o worker do portal.

Formato do arquivo (UEFLUX_CAMERAS_FILE, padrao <SNAPSHOTS_DIR>/cameras_auto.json):
{
  "credentials": [["USUARIO", "SENHA"]],
  "cameras": [
    {"id": "cam-extra-xxxx", "name": "CAMERA 1", "ip": "IP_DA_CAMERA", "vendor": "intelbras"}
  ]
}
"""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import socket
import threading
import time
import uuid
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Tuple
from urllib.parse import quote, urlparse, urlunparse

log = logging.getLogger("ueflux.discovery")

DAHUA = ["/cam/realmonitor?channel=1&subtype=0"]
HIKVISION = ["/Streaming/Channels/101", "/h264/ch1/main/av_stream"]
GENERIC = [
    "/onvif1", "/stream1", "/live/ch00_0", "/11", "/h264", "/live", "/profile1",
    "/media/video1", "/user=admin_password=_channel=1_stream=0.sdp", "/",
]
VENDOR_PATHS = {
    "intelbras": DAHUA + HIKVISION + GENERIC,
    "dahua": DAHUA + HIKVISION + GENERIC,
    "hikvision": HIKVISION + DAHUA + GENERIC,
    "giga": GENERIC + DAHUA + HIKVISION,
}
DEFAULT_PATHS = DAHUA + HIKVISION + GENERIC


def cameras_file() -> Path:
    custom = os.getenv("UEFLUX_CAMERAS_FILE", "").strip()
    if custom:
        return Path(custom)
    return Path(os.getenv("SNAPSHOTS_DIR", "/app/data/snapshots")) / "cameras_auto.json"


def load_config() -> Tuple[List[Tuple[str, str]], List[dict]]:
    path = cameras_file()
    if not path.exists():
        return [], []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:  # arquivo malformado nao derruba a IA
        log.warning("cameras_auto.json invalido: %s", exc)
        return [], []
    creds = [(str(u), str(p)) for u, p in data.get("credentials", []) if u is not None]
    cams = [c for c in data.get("cameras", []) if isinstance(c, dict) and c.get("id") and c.get("ip")]
    return creds, cams


def port_open(ip: str, port: int, timeout: float = 1.5) -> bool:
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except OSError:
        return False


# ---------------------------------------------------------------- RTSP probe
def _rtsp_request(sock: socket.socket, url: str, cseq: int, auth: Optional[str]) -> Tuple[int, Dict[str, str]]:
    lines = [f"DESCRIBE {url} RTSP/1.0", f"CSeq: {cseq}", "Accept: application/sdp", "User-Agent: UEFlux-Discovery"]
    if auth:
        lines.append(f"Authorization: {auth}")
    sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
    buf = b""
    while b"\r\n\r\n" not in buf and len(buf) < 65536:
        chunk = sock.recv(4096)
        if not chunk:
            break
        buf += chunk
    raw_head, _, rest = buf.partition(b"\r\n\r\n")
    head = raw_head.decode("latin-1", "replace").split("\r\n")
    # descarta o corpo (SDP) para a conexao ficar limpa
    m = re.search(rb"(?im)^content-length:\s*(\d+)", raw_head)
    remaining = (int(m.group(1)) if m else 0) - len(rest)
    while remaining > 0:
        chunk = sock.recv(min(4096, remaining))
        if not chunk:
            break
        remaining -= len(chunk)
    if not head or not head[0].startswith("RTSP/"):
        return 0, {}
    try:
        code = int(head[0].split()[1])
    except (IndexError, ValueError):
        return 0, {}
    headers: Dict[str, str] = {}
    for line in head[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            key = k.strip().lower()
            # Guarda o primeiro WWW-Authenticate Digest se houver mais de um
            if key == "www-authenticate" and key in headers and headers[key].lower().startswith("digest"):
                continue
            headers[key] = v.strip()
    return code, headers


def _auth_header(challenge: str, user: str, password: str, method: str, uri: str) -> Optional[str]:
    if challenge.lower().startswith("basic"):
        return "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()
    if not challenge.lower().startswith("digest"):
        return None
    params = dict(re.findall(r'(\w+)="?([^",]*)"?', challenge[6:]))
    realm, nonce = params.get("realm", ""), params.get("nonce", "")
    ha1 = hashlib.md5(f"{user}:{realm}:{password}".encode()).hexdigest()
    ha2 = hashlib.md5(f"{method}:{uri}".encode()).hexdigest()
    qop = params.get("qop")
    if qop:
        nc, cnonce = "00000001", uuid.uuid4().hex[:16]
        resp = hashlib.md5(f"{ha1}:{nonce}:{nc}:{cnonce}:auth:{ha2}".encode()).hexdigest()
        return (f'Digest username="{user}", realm="{realm}", nonce="{nonce}", uri="{uri}", '
                f'response="{resp}", qop=auth, nc={nc}, cnonce="{cnonce}"')
    resp = hashlib.md5(f"{ha1}:{nonce}:{ha2}".encode()).hexdigest()
    return f'Digest username="{user}", realm="{realm}", nonce="{nonce}", uri="{uri}", response="{resp}"'


def rtsp_describe_ok(ip: str, port: int, path: str, user: str, password: str, timeout: float = 3.0) -> int:
    """Retorna 200 se o caminho existe e a senha serve; 401 se a senha falha; outro codigo/0 caso contrario."""
    url = f"rtsp://{ip}:{port}{path}"
    with socket.create_connection((ip, port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        code, headers = _rtsp_request(sock, url, 1, None)
        if code == 200:
            return 200  # camera sem autenticacao
        if code != 401:
            return code
        auth = _auth_header(headers.get("www-authenticate", ""), user, password, "DESCRIBE", url)
        if not auth:
            return 401
        # mesma conexao: algumas cameras (Intelbras/Dahua) atrelam o nonce ao socket
        code, _ = _rtsp_request(sock, url, 2, auth)
        return code


def build_rtsp_url(ip: str, port: int, path: str, user: str, password: str) -> str:
    cred = f"{quote(user, safe='')}:{quote(password, safe='')}@" if user else ""
    return f"rtsp://{cred}{ip}:{port}{path}"


# ---------------------------------------------------------------- ONVIF probe
def _onvif_post(url: str, body: str, user: str, password: str, timeout: float) -> Optional[str]:
    import urllib.request
    nonce = os.urandom(16)
    created = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    digest = base64.b64encode(hashlib.sha1(nonce + created.encode() + password.encode()).digest()).decode()
    envelope = f"""<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"
 xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"
 xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">
<s:Header><wsse:Security><wsse:UsernameToken><wsse:Username>{user}</wsse:Username>
<wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">{digest}</wsse:Password>
<wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">{base64.b64encode(nonce).decode()}</wsse:Nonce>
<wsu:Created>{created}</wsu:Created></wsse:UsernameToken></wsse:Security></s:Header>
<s:Body>{body}</s:Body></s:Envelope>"""
    req = urllib.request.Request(url, data=envelope.encode(), headers={"Content-Type": "application/soap+xml; charset=utf-8"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read().decode("utf-8", "replace")
    except Exception:
        return None


def onvif_stream_uri(ip: str, user: str, password: str, timeout: float = 4.0) -> Optional[str]:
    for port in (80, 8899, 8080, 2020):
        if not port_open(ip, port, 1.0):
            continue
        device = f"http://{ip}:{port}/onvif/device_service"
        caps = _onvif_post(device, '<GetCapabilities xmlns="http://www.onvif.org/ver10/device/wsdl"><Category>Media</Category></GetCapabilities>', user, password, timeout)
        media = None
        if caps:
            m = re.search(r"<[^>]*Media>.*?<[^>]*XAddr>([^<]+)<", caps, re.S)
            media = m.group(1).strip() if m else None
        media = media or f"http://{ip}:{port}/onvif/media_service"
        profiles = _onvif_post(media, '<GetProfiles xmlns="http://www.onvif.org/ver10/media/wsdl"/>', user, password, timeout)
        if not profiles:
            continue
        tokens = re.findall(r'Profiles[^>]*token="([^"]+)"', profiles)
        for token in tokens[:1]:
            body = ('<GetStreamUri xmlns="http://www.onvif.org/ver10/media/wsdl"><StreamSetup>'
                    '<Stream xmlns="http://www.onvif.org/ver10/schema">RTP-Unicast</Stream>'
                    '<Transport xmlns="http://www.onvif.org/ver10/schema"><Protocol>RTSP</Protocol></Transport>'
                    f'</StreamSetup><ProfileToken>{token}</ProfileToken></GetStreamUri>')
            res = _onvif_post(media, body, user, password, timeout)
            m = re.search(r"<[^>]*Uri>(rtsp://[^<]+)<", res or "")
            if m:
                uri = m.group(1).replace("&amp;", "&")
                parsed = urlparse(uri)
                netloc = f"{quote(user, safe='')}:{quote(password, safe='')}@{parsed.hostname or ip}:{parsed.port or 554}"
                return urlunparse(parsed._replace(netloc=netloc))
    return None


def discover_source(ip: str, vendor: str, creds: Iterable[Tuple[str, str]], port: int = 554) -> Optional[str]:
    creds = list(creds) or [("admin", "admin")]
    paths = VENDOR_PATHS.get((vendor or "").lower(), DEFAULT_PATHS)
    for path in paths:
        try:
            first = rtsp_describe_ok(ip, port, path, *creds[0])
        except OSError:
            return None  # camera saiu do ar durante a sondagem
        if first == 200:
            return build_rtsp_url(ip, port, path, *creds[0])
        if first != 401:
            continue  # caminho inexistente (404/400...) para esta marca
        for user, password in creds[1:]:
            try:
                if rtsp_describe_ok(ip, port, path, user, password) == 200:
                    return build_rtsp_url(ip, port, path, user, password)
            except OSError:
                return None
            time.sleep(0.3)  # evita bloqueio por tentativas seguidas
    for user, password in creds:
        uri = onvif_stream_uri(ip, user, password)
        if uri:
            return uri
    return None


class CameraDiscovery(threading.Thread):
    """Thread que vigia as cameras configuradas e inicia as que aparecerem."""

    def __init__(
        self,
        current_source: Callable[[str], str],
        worker_state: Callable[[str], Optional[str]],
        on_found: Callable[[dict, str], None],
        interval: float = 20.0,
        stale_after: float = 60.0,
    ):
        super().__init__(daemon=True, name="camera-discovery")
        self.current_source = current_source
        self.worker_state = worker_state
        self.on_found = on_found
        self.interval = interval
        self.stale_after = stale_after
        self.status: Dict[str, dict] = {}
        self._failing_since: Dict[str, float] = {}
        self._stop = threading.Event()

    def stop(self):
        self._stop.set()

    def run(self):
        while not self._stop.is_set():
            try:
                self.scan_once()
            except Exception:
                log.exception("falha no ciclo de descoberta de cameras")
            self._stop.wait(self.interval)

    def scan_once(self):
        creds, cams = load_config()
        for cam in cams:
            cam_id, ip = cam["id"], cam["ip"]
            port = int(cam.get("port", 554))
            online = port_open(ip, port)
            state = self.worker_state(cam_id)  # None = sem worker
            entry = self.status.setdefault(cam_id, {"ip": ip, "name": cam.get("name", cam_id)})
            entry.update(online=online, worker=state, checked_at=time.time())
            if not online:
                self._failing_since.pop(cam_id, None)
                continue
            if state in ("processing", "disabled"):  # disabled = desligada pelo operador
                self._failing_since.pop(cam_id, None)
                continue
            source = self.current_source(cam_id)
            if state is not None and source:
                # worker existe mas nao conecta: so redescobre se ficar preso por muito tempo
                since = self._failing_since.setdefault(cam_id, time.time())
                if time.time() - since < self.stale_after:
                    continue
            found = discover_source(ip, cam.get("vendor", ""), creds, port)
            entry["discovered"] = bool(found)
            if not found:
                log.warning("camera %s (%s) online, mas nenhum caminho RTSP/senha funcionou", cam_id, ip)
                continue
            self._failing_since.pop(cam_id, None)
            if found == source and state is not None:
                continue  # mesma fonte; o worker continua tentando sozinho
            log.info("camera %s (%s) encontrada", cam_id, ip)
            self.on_found(cam, found)
