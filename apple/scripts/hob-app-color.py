"""Writes an asset catalog color set for a hob app's background: hob-app-color.py '#050b14'."""

import json
import re
import sys

value = sys.argv[1].strip()
if not re.fullmatch(r"#?[0-9a-fA-F]{6}", value):
    sys.exit(f"HOB_APP_BACKGROUND must be a color like #050b14, not {value!r}.")
hex_value = value.lstrip("#")
red, green, blue = (f"0x{hex_value[i:i + 2].upper()}" for i in (0, 2, 4))
color = {"color-space": "srgb", "components": {"alpha": "1.000", "red": red, "green": green, "blue": blue}}
print(json.dumps({"colors": [{"color": color, "idiom": "universal"}], "info": {"author": "xcode", "version": 1}}, indent=2))
