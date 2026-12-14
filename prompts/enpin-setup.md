---
description: Audit workspace file encodings and preview a .enpin.json configuration
argument-hint: "[target-dir]"
---
Inspect the file-encoding and line-ending profile of `${1:-.}` before making any configuration changes:

1. Check existing project declarations (`.editorconfig`, `.gitattributes`, `pom.xml`, `CMakeLists.txt`) and run `/enpin-scan` + `/enpin-scan --damaged` (or `npx enpin scan ${1:-.} --damaged`) to detect `UNKNOWN` files or pre-existing `U+FFFD` / mojibake damage.
2. Preview the recommended `.enpin.json` without writing to disk via `/enpin-init --dry-run` (or preset templates: `embedded-c`, `legacy-java-web`, `mixed-repo`, `all-utf8`).
3. Summarize the detected encodings, line-ending styles (`CRLF` vs `LF` vs `MIXED`), any damaged or `UNKNOWN` files, and the proposed `.enpin.json` (plus optional `npx enpin check --staged` CI gate), then wait for confirmation before writing `.enpin.json`.
