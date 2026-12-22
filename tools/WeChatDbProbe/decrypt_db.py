"""Decrypt one WeChat 4.x SQLCipher4/WCDB database file (page-by-page AES-256-CBC).

Layout per page (4096 bytes, reserve 80):
  page 0: [0..15] salt (plaintext) | [16..4015] ciphertext | [4016..4031] IV | [4032..4095] HMAC-SHA512
  page N: [0..4015] ciphertext | [4016..4031] IV | [4032..4095] HMAC-SHA512
HMAC input = ciphertext + IV + u32le(page_no).
Plaintext page = decrypted bytes + 80 zero reserve bytes.

Usage:
  python decrypt_db.py --key <48-byte rawkey hex> --in <enc db> --out <dec db> [--verify-pages 8]
"""
import argparse
import hashlib
import hmac
import os
import struct
import sys

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

PAGE_SIZE = 4096
RESERVE = 80
IV_SIZE = 16


def page_hmac(mac_key, page, page_no, first):
    body = page[16:] if first else page
    content = body[: PAGE_SIZE - RESERVE - (16 if first else 0)]
    iv = body[len(content) : len(content) + IV_SIZE]
    mac = hmac.new(mac_key, content + iv + struct.pack("<I", page_no), hashlib.sha512).digest()
    return mac == body[len(content) + IV_SIZE : len(content) + IV_SIZE + 64]


def decrypt_file(in_path, out_path, rawkey, verify_pages=8):
    enc_key, rk_salt = rawkey[:32], rawkey[32:]
    mac_salt = bytes(b ^ 0x3A for b in rk_salt)
    mac_key = hashlib.pbkdf2_hmac("sha512", enc_key, mac_salt, 2, 32)

    total = os.path.getsize(in_path)
    pages = total // PAGE_SIZE
    bad = 0
    with open(in_path, "rb") as fin, open(out_path, "wb") as fout:
        for i in range(pages):
            page = fin.read(PAGE_SIZE)
            first = i == 0
            body = page[16:] if first else page
            ct_len = len(body) - RESERVE
            ct = body[:ct_len]
            iv = body[ct_len : ct_len + IV_SIZE]
            if verify_pages and (i < verify_pages or i % 997 == 0 or i == pages - 1):
                if not page_hmac(mac_key, page, i + 1, first):
                    bad += 1
            dec = Cipher(algorithms.AES(enc_key), modes.CBC(iv)).decryptor()
            pt = dec.update(ct) + dec.finalize()
            if first:
                pt = b"SQLite format 3\x00" + pt
                # ensure reserve-space header byte is 80
                pt = bytearray(pt + b"\x00" * RESERVE)
                pt[20] = RESERVE
                fout.write(bytes(pt))
            else:
                fout.write(pt + b"\x00" * RESERVE)
    return pages, bad


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--key", required=True)
    ap.add_argument("--in", dest="inp", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--verify-pages", type=int, default=8)
    args = ap.parse_args()
    rawkey = bytes.fromhex(args.key)
    if len(rawkey) != 48:
        print("rawkey must be 48 bytes (96 hex)")
        return 2
    pages, bad = decrypt_file(args.inp, args.out, rawkey, args.verify_pages)
    print(f"pages={pages} hmac_bad={bad} out={args.out}")
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
