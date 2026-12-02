import Base
import element-crypto@0.1.0.0/sha1.bend as Sha1
import ezhttp@0.26.0.0/src/b64.bend as B64

def accept_digest(+bs: List<&2, U32>) -> List<&2, U32>:
  Sha1.digest(bs)

# bs is the ASCII WebSocket key followed by the RFC 6455 GUID.
# The byte-oriented encoder takes the digest directly, without a text conversion.
def accept_token(+bs: List<&2, U32>) -> String:
  B64.b64.go(Sha1.digest(bs), B64.Need3{})

def main() -> U32:
  0
