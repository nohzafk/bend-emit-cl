import Base
import bend-kit-csv@0.3.0.0/csv.bend as C
import bend-kit-bytes@0.3.3.0/bytes.bend as Bytes

def fin(r: Result<&1, &1, U32, List<&1, List<&1, Bytes.Bytes>>>) -> String:
  match r:
    case Fail{e}:
      "E"
    case Done{v}:
      Bytes.to_string(C.encode(v))

def roundtrip(s: String) -> String:
  fin(C.parse(Bytes.from_string(s)))
