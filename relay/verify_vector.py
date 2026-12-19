"""Independent protocol example. Run with Python 3 and OpenSSL 3 on PATH."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile


def decode(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def encode(parts):
    return json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def verify(page, folder):
    event, = page["events"]
    origin = page["origin"]
    stamp, nonce = event["created"], event["nonce"]
    data = encode(["reblurit/id/1", origin, stamp, nonce])
    post_id = hashlib.sha256(data).hexdigest()
    if post_id != event["id"] or event["origin"] != origin:
        raise ValueError("Wrong post ID or origin")
    payload = encode(["reblurit/event/1", origin, post_id, nonce, event["seq"],
                      event["kind"], stamp, event["text"]])
    # RFC 8410 Ed25519 SubjectPublicKeyInfo for OpenSSL's DER reader.
    (folder / "key").write_bytes(bytes.fromhex("302a300506032b6570032100") + decode(origin))
    (folder / "sig").write_bytes(decode(event["sig"]))
    (folder / "payload").write_bytes(payload)
    subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin",
                    "-keyform", "DER", "-inkey", "key", "-in", "payload",
                    "-sigfile", "sig"], cwd=folder, check=True)
    return post_id


if __name__ == "__main__":
    fixture = json.loads(Path(__file__).with_name("vector.json").read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory() as temp:
        original = verify(fixture["postPage"], Path(temp))
        removal = verify(fixture["removalPage"], Path(temp))
        if original != removal:
            raise ValueError("Removal ID mismatch")
        print("Common post ID", original)
