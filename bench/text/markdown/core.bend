# Shared CommonMark rendering and untimed answer check.
import Base
import bend-kit-markdown@0.3.9.0/markdown.bend as M

def to_html(s: String) -> String:
  M.to_html(s)

# FNV-1a over the output octets; HTML for this fixture is ASCII.
def fnv(s: String, h: U32) -> U32:
  match s:
    case SNil{}:
      h
    case SCon{Chr{c}, t}:
      fnv(t, (U32.xor(h, c) * 16777619 : U32))

def check.html(text: String) -> String:
  U32.show(fnv(text, 2166136261))
