import Base
import bend-kit-json@0.7.2.0/json.bend as J
import bend-kit-bytes@0.3.3.0/bytes.bend as Bytes

def fin(m: Maybe<&1, J.Val>) -> String:
  match m:
    case None{}:
      "E"
    case Some{v}:
      Bytes.to_string(J.encode.bytes(v))

def roundtrip(s: String) -> String:
  fin(J.parse.bytes(J.utf8(s)))
