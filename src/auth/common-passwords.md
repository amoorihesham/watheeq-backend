# common-passwords.txt

The bundled common-password list that sign-up refuses (ADR 0007, `password_too_common`).

## Source

- File: `Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt` from [SecLists](https://github.com/danielmiessler/SecLists), commit `c205c36a445bff37f8e58a9ec829105cd4975c58`.
- SHA-256 of the downloaded file: `424a3e03a17df0a2bc2b3ca749d81b04e79d59cb7aeec8876a5a3f308d0caf51`.
- The list is the most frequent million of the ten million passwords Mark Burnett (xato.net) published in 2015 from public breach dumps.
- Licence: SecLists is distributed under the MIT licence, reproduced below.

## How this file was made

The contract already refuses passwords shorter than 12 or longer than 128 characters, so only entries of 12 to 128 characters can ever match.
Matching ignores case, so entries are lowercased and deduplicated.

```sh
tr -d '\r' < xato-net-10-million-passwords-1000000.txt \
  | LC_ALL=C.UTF-8 awk 'length($0) >= 12 && length($0) <= 128 { print tolower($0) }' \
  | LC_ALL=C sort -u > common-passwords.txt
```

Result: 46,146 entries, one per line.

## Licence

```
MIT License

Copyright (c) 2018 Daniel Miessler

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
