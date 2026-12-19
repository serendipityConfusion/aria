import json
import re
import sys

text = sys.stdin.buffer.read().decode("utf-8")
print(json.dumps({"lines": len(re.split(r"\r\n?|\n", text)) if text else 0, "codePoints": len(text)}))
