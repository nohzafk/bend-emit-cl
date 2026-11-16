import Base
import bend-kit-markdown@0.1.0.0/markdown.bend as M

def html(s: String) -> String:
  M.to_html(s)
