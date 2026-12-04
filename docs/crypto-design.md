# Crypto design

Status: draft, 2026-10-26, last changed 2026-12-04. Implements the decisions in the private `whistledoor-app/docs/PLAN.md` and issue #2, against the actors in [threat-model.md](threat-model.md). `packages/crypto` must match this document; a change here comes first, code second.

Items marked **(proposed)** go beyond the settled decisions and need sign-off in review. Items marked **open** are not decided.

## 1. Rules

- libsodium only, through libsodium.js (`libsodium-wrappers-sumo`, because the standard build lacks `crypto_pwhash`). Same library in the browser and in Node tests.
- High-level calls only. Allowed:
  - `crypto_box_keypair`, `crypto_box_seed_keypair`, `crypto_box_seal`, `crypto_box_seal_open`
  - `crypto_secretbox_easy`, `crypto_secretbox_open_easy`
  - `crypto_pwhash` (Argon2id13)
  - `crypto_generichash`, `crypto_kdf_derive_from_key`: needed to split one secret into independent keys (sections 2 and 3)
  - `crypto_secretstream_xchacha20poly1305_*`: for files (section 6)
  - `randombytes_buf`, `memzero`, `memcmp` (constant-time compare, for the recovery proof in section 4)
- No hand-built constructions: no custom modes, no manual nonce counters, no raw ChaCha or HMAC.
- Every key derivation uses its own `crypto_kdf` context (8 bytes) so keys from different purposes can never collide: `WDcase01`, `WDpass01`, `WDrcvr01`.
- Every stored ciphertext starts with a 1-byte format version (`0x01`), so formats and parameters can change later without guessing. Formats below show it as `0x01 ||`. A reader rejects any other version.
- Every function has fixed test vectors that run in Node and the browser. Randomness is passed in as a parameter in tests, never mocked globally.

## 2. Case code

Decided: 100 random bits, 20 Base32 characters plus a check character in 5 groups, shown once, last group confirmed, copy / .txt / print, error-tolerant input. The server never receives the code.

- **Alphabet:** Crockford Base32 (`0-9 A-Z` without `I L O U`). **(proposed)** On input: uppercase, drop spaces and dashes, read `I`/`L` as `1` and `O` as `0`. Display: `XXXX-XXXX-XXXX-XXXX-XXXXC` (check character below).
- **Generate:** `randombytes_buf(13)`, clear the last 4 bits, encode the first 100 bits as 20 characters.
- **Derive:**
  ```
  seed      = crypto_generichash(32, codeBytes)          // 13 decoded bytes
  lookupId  = crypto_kdf_derive_from_key(32, 1, "WDcase01", seed)
  caseKey   = crypto_kdf_derive_from_key(32, 2, "WDcase01", seed)
  ```
- `lookupId` goes to the server and identifies the case. The server stores only `crypto_generichash(lookupId)`, so a database leak does not let anyone log in as the reporter. **(proposed)**
- `caseKey` never leaves the reporter's browser except sealed to the tenant (section 5).
- 100 bits makes guessing a `lookupId` or `caseKey` impractical, so no slow hash is needed here. The API still rate-limits lookups.
- **Check character.** Decided 2026-10-27. A 21st character catches typos in the browser, before any lookup request. Without it, a typo looks exactly like "no such case": the reporter may think the report was deleted, and every typo counts against the lookup rate limit.
  - Crockford's own check symbol (mod 37) is not used: it adds `* ~ $ = U`, which are awkward on phone keyboards and on paper, and 5 in 37 codes would need one.
  - Instead, with the 20 code characters as values `c_1 … c_20` (0–31) and arithmetic in GF(2^5) with polynomial `x^5 + x^2 + 1`:
    ```
    check = sum over i = 1..20 of  alpha^i * c_i      // alpha = x, i.e. 2
    ```
    encoded as one more character of the same alphabet. The weights `alpha^1 … alpha^20` are distinct and non-zero, so every single wrong character and every swap of two adjacent different characters changes `check`.
  - Display: `XXXX-XXXX-XXXX-XXXX-XXXXC`, the check character joins the last group. On input exactly 21 characters are required; a wrong check character is reported as a typo and nothing is sent.
  - Not cryptographic and adds no security: it is computed from the code, so it reveals nothing new. Generation and derivation do not change; `codeBytes` are still the 13 bytes of the first 20 characters.

## 3. Handler password: authKey and kek

Decided: browser Argon2id, split into `authKey` (to better-auth, hashed again there) and `kek` (never leaves the browser). TOTP 2FA on top.

```
master  = crypto_pwhash(32, utf8(nfc(password)), salt, opslimit, memlimit, ARGON2ID13)
authKey = crypto_kdf_derive_from_key(32, 1, "WDpass01", master)
kek     = crypto_kdf_derive_from_key(32, 2, "WDpass01", master)
```

- `password` is normalized to Unicode NFC, then UTF-8 encoded. The same password with umlauts can otherwise arrive as NFC or NFD depending on OS, keyboard or copy-paste, and the handler would be locked out. No other changes: no trimming, no case folding. **(proposed)**
- `salt`: 16 random bytes per handler, stored on the server next to `opslimit` and `memlimit`, fetched by email before login. For unknown emails the server returns a deterministic fake salt (keyed hash of the email) so the endpoint does not reveal who has an account. **(proposed)**
- `authKey` is sent hex-encoded as the better-auth "password"; better-auth hashes it again. A server that only stores that hash cannot recover `kek`.
- **Parameters.** Decided 2026-10-27: `opslimit = 3`, `memlimit = 64 MiB`, close to Bitwarden's Argon2id default. Stored per handler, so they can be raised later by re-deriving at the next login.
  - Measured with `libsodium-wrappers-sumo` 0.8.4 (WebAssembly, one lane), median of 3:

    | Where | 2 / 19 MiB (floor) | 3 / 32 MiB | 2 / 64 MiB | 3 / 64 MiB |
    | --- | --- | --- | --- | --- |
    | Node 22, Apple M3 Pro | 22 ms | 54 ms | 82 ms | 130 ms |
    | Chromium, M3 Pro | 20 ms | 54 ms | 82 ms | 117 ms |
    | Chromium, CPU throttled 4x | 89 ms | 225 ms | 324 ms | 464 ms |
    | Chromium, CPU throttled 6x | 126 ms | 330 ms | 457 ms | 662 ms |

  - CPU throttling does not model the slower memory of cheap phones, so a low-end Android phone is estimated at 10–20x the M3 Pro: about 1.3–2.6 s for one login. Handlers log in once per session, mostly from office computers, so that is acceptable. 128 MiB is not used: it doubles that time and risks WebAssembly allocation failures on phones with little memory.
  - Before 1.0, one measurement on a real low-end Android phone confirms this. If it takes more than about 3 s, lower `opslimit` to 2 and keep 64 MiB.
- **Client minimum (proposed):** `opslimit >= 2`, `memlimit >= 19 MiB` (19,922,944 bytes), OWASP's minimum Argon2id configuration. Parameters come from the server, so a compromised server (threat model, actor 2) could serve cheap ones, receive an `authKey` from a weak hash, and guess the password offline far faster, which also yields `kek`. The browser therefore refuses to derive with parameters below this floor and stops the login without sending anything. The floor is a constant in `packages/crypto`, never fetched from the server.
  - The fake-salt response for unknown emails returns the current defaults, so it never trips the floor.
  - The final defaults (open item 2) must stay at or above the floor. The floor can only be raised once every stored handler's parameters are above the new value, otherwise those handlers cannot log in.
- `master` is wiped with `memzero` right after the two subkeys are derived.
- Changing the password: derive new `authKey` and `kek`, re-wrap the handler's private key, update both on the server in one request. The key pair stays the same.
- **Forgot password.** Decided 2026-11-10. Without the old password there is no `kek`, so `wrappedHandlerSk` cannot be opened by anyone. A reset therefore ends in a new key pair, never in the old one:
  1. The handler asks for a link on the login page. The server answers the same for every email and mails a link only to a known one: `https://app…/passwort#<token>`, 256 random bits, one use, valid 1 hour. The server stores only a hash of the token. The token sits in the fragment so it never lands in access logs or a `Referer`.
  2. The link alone is not enough: the handler passes their second factor (passkey or TOTP) first. A mailbox someone else can read must not be a way in, even to an account without keys. An account whose factor a colleague has just reset (section 4, lost second factor) has none to pass and enrols a new one right after, as at the next login today.
     A handler who lost factor and password and has no colleague to reset the factor proves the recovery key instead (section 4, recovery proof), then enrols a new factor after step 4.
  3. The browser picks the new password and makes everything new: `salt`, `authKey`, `kek` (section 3), `crypto_box_keypair` for a new handler key pair, and `wrappedHandlerSk` under the new `kek`.
  4. One request replaces credential, salt, parameters, `handlerPk` and `wrappedHandlerSk`, and **deletes every grant** of the handler, in every tenant: they are sealed to the old `handlerPk` and nobody can open them any more. The same transaction ends every session of the account, deletes open recovery challenges, writes `password.reset` into the audit log of every tenant of the handler, and uses up the token. A notice goes to the address afterwards, without a link.
  5. The handler is now a member without a grant, exactly like an invited one who is waiting: their app shows their new fingerprint, and another handler restores access with the fingerprint check (section 4, grant). Or the handler uses the recovery key (section 4, restore with the recovery key).
- Nothing in a reset lets the server or support give back access: the server only ever learns the new public key, and a grant still needs someone holding `tenantSk`. With no other handler and no recovery key, the cases are lost, which the reset page says before step 4.

## 4. Keys: handlers, tenants, recovery

Decided: one X25519 key pair per handler; the tenant key is wrapped once per handler; re-grant by another handler; recovery key at onboarding.

**Handler key pair.** Created in the browser at signup with `crypto_box_keypair`. The server stores:
```
handlerPk
wrappedHandlerSk = 0x01 || nonce(24) || crypto_secretbox_easy(handlerSk, nonce, kek)
```
One handler key pair serves every tenant the handler belongs to, which keeps the later ombudsperson mode possible.

**Tenant key pair.** Created by the first handler's browser at onboarding with `crypto_box_keypair`. `tenantPk` is public and is what reporters encrypt to. `tenantSk` is stored only wrapped:
```
grant(handler) = 0x01 || crypto_box_seal(tenantSk, handlerPk)
```
- **Unlock:** password → `kek` → open `wrappedHandlerSk` → `handlerSk` → `crypto_box_seal_open(grant)` → `tenantSk`.
- **Grant / re-grant:** an unlocked handler fetches the new handler's `handlerPk` and uploads `0x01 || crypto_box_seal(tenantSk, newHandlerPk)`. This covers adding a handler and restoring one who forgot their password (the forgotten handler gets a new key pair first). The grant is only uploaded after the fingerprint check below.
- **Remove:** delete that handler's membership with its grant and end every session of the account, in one request. Decided 2026-11-10: until rotation is built (below, after launch), removal does only this. The removing handler's app says that the removed person keeps what they have already seen, and the customer docs say so too.
  - Any member with a grant may remove another member; nobody can remove themself, so at least one member with a grant always stays. With roles this moves to Firmen-Admin.
  - A removed handler keeps their account and their other tenants. Their key pair stays: it never held more than grants, and the grant for this tenant is gone.

**Fingerprints.** Decided 2026-10-27. A compromised server could hand an unlocked handler its own public key instead of the new handler's and receive `tenantSk`, or serve reporters a fake `tenantPk`. Public keys are therefore checked by fingerprint:
```
fingerprint(pk) = crypto_generichash(13, pk) with the last 4 bits cleared   // 100 bits
```
shown like a case code (section 2) but without the check character: 20 Crockford characters, `XXXX-XXXX-XXXX-XXXX-XXXX`. It is compared, not typed in full. 100 bits make finding another key with the same fingerprint impractical.
- **Grant:** the new handler's app shows their own fingerprint. They read it to the granting handler in person or by phone; the granting handler types all 20 characters. Only on a full match is the grant uploaded. This step cannot be skipped.
  - Changed 2026-12-04 (whistledoor-app#111): until then only the last group was typed and groups 1–4 were compared aloud. The app enforced 20 bits, and a compromised server that knows the real `handlerPk` can generate a key with the same last group in about 2^20 tries, seconds to a minute on one core. Typing the full fingerprint enforces all 100 bits; grants are rare enough for the extra typing.
- **Recovery key:** no check needed; `recoveryPk` is derived in the same browser that holds the key.
- **Reporters:** the QR poster links to `https://<tenant>.melden.whistledoor.at/#fp=<20 characters>`. Browsers never send the fragment to the server. The reporter app compares it with the fetched `tenantPk` and refuses to submit on a mismatch. This turns key substitution into code substitution, which the published bundle hash makes detectable (threat model D9). Reporters who type the address by hand get no check.

**Tenant key rotation.** Decided 2026-10-27; built after launch. Until then removal is the simple form above. A removed handler keeps whatever they have already seen: `tenantSk` and every `caseKey` they could open. Rotation cannot undo that. It protects reports filed after the removal, in case the removed handler later obtains ciphertext (a database leak, or someone helping them).
- Offered on every removal, on by default, and mandatory when the removal reason is "conflict".
- Done by the removing handler's browser, in one request: new tenant key pair; for every case, open `envelope` with the old `tenantSk` and seal `caseKey` to the new `tenantPk`, and do the same for `notesEnvelope` and `notesKey` (section 5); new grants for every remaining handler; a new recovery grant, which needs only `recoveryPk`, not the recovery key. No report content is re-encrypted.
- The tenant fingerprint changes, so old posters stop working. The handler app says so and offers new posters. On a mismatch the reporter page says the poster is out of date and points to the current one or to typing the address.

**Recovery key.** Decided: mandatory at onboarding unless there are at least two handlers.
```
recoveryKey = randombytes_buf(20)                       // 160 bits, 32 Crockford chars, 8 groups
seed        = crypto_kdf_derive_from_key(32, 1, "WDrcvr01", crypto_generichash(32, recoveryKey))
(recoveryPk, recoverySk) = crypto_box_seed_keypair(seed)
grant(recovery) = 0x01 || crypto_box_seal(tenantSk, recoveryPk)
```
- The recovery key acts as one more handler, so unlock and grant work the same way. **(proposed)**
- Shown once, confirmed by re-typing the last group, then offered as print / .txt. The server stores `recoveryPk` and the grant, never the key.
- Using it: enter the recovery key → `tenantSk` → grant to a (new) handler key pair → done.

**Restore with the recovery key.** Decided 2026-11-10. A signed-in handler without a grant in a tenant (after a password reset, section 3) grants themself from the recovery key:
```
client:  recoveryKeyPair  = derived from the typed key (above)
         proof            = recovery proof (below), one fresh challenge
         tenantSk         = crypto_box_seal_open(grant(recovery), recoveryKeyPair)
         check            = tenantKeyMatches(tenantPk, tenantSk)   // seal 32 random bytes to tenantPk, open with tenantSk
         grant(self)      = 0x01 || crypto_box_seal(tenantSk, ownHandlerPk)
server:  checks proof as below, then stores grant(self) only onto the handler's own row without a grant
```
- No fingerprint check: `ownHandlerPk` comes from the same browser that made the key pair at the reset, not from the server.
- The `check` line makes sure the recovery grant really holds the key that reporters encrypt to, before anything is uploaded. A server could otherwise hand out a recovery grant for a key of its own; the handler would then read nothing, but would not know why. The test uses only `crypto_box_seal` and `crypto_box_seal_open`.
- The server cannot tell a correct `grant(self)` from garbage; it does not need to. The proof shows the caller holds the recovery key, which is full access to `tenantSk` anyway, and a wrong grant hurts only its own holder.
- Audited as `recovery.used` and `member.granted` with the handler as actor and target. The app then offers a new recovery key, since the old one was typed into a browser; replacing it is not required.

**Recovery proof.** Decided 2026-11-01. A handler who lost their second factor proves they hold the recovery key.
- No colleague gate (changed 2026-11-10). The proof used to be offered only when no other member with a grant shared a tenant with the handler. A colleague who has left but was never removed then blocked the recovery key while being unable to help. The recovery key gives full access to `tenantSk` anyway, so asking a colleague first adds no protection. The app still suggests the colleague first and offers the key as the other way. The key never leaves the browser, and the recovery key pair has no signing key, so the proof is opening something sealed to `recoveryPk`:
```
server:  challenge = randombytes_buf(32)
         sealed    = 0x01 || crypto_box_seal("WDchal01" || challenge, recoveryPk)   // 89 bytes, sent to the client
         expected  = crypto_generichash(32, challenge, key = "WDrcvr01 recovery proof")   // the only thing kept
client:  rejects sealed unless it is exactly 89 bytes
         opened    = crypto_box_seal_open(sealed, recoveryKeyPair)
         rejects opened unless it starts with "WDchal01"
         proof     = crypto_generichash(32, opened[8..40], key = "WDrcvr01 recovery proof")   // sent to the server
server:  memcmp(proof, expected), constant time
```
- **Two guards against a server that sends the recovery grant as the challenge.** `grant(recovery)` is also something sealed to `recoveryPk`, and a compromised server could send it in place of a challenge; a client that returned what it opened would hand over `tenantSk`.
  - The challenge has its own shape: an 8-byte prefix in front of the 32 random bytes, so it is 89 bytes stored while a grant is 81. The client refuses anything else before opening it. (Changed 2026-12-04; before, the challenge had the grant's exact shape.)
  - The client returns a keyed hash, never `opened`. Even if something slipped past the shape check, the server would learn a keyed hash of a 256-bit random value, which no key is derived from. The key separates the proof from every other `crypto_generichash` in this design. (Changed 2026-12-04; before, it was the unkeyed `messageHash`.)
- In `@whistledoor/crypto` these are `createRecoveryChallenge` and `recoveryProofMatches` (server) and `answerRecoveryChallenge` (client), which returns only the proof. Callers never handle the opened challenge.
- One try per challenge, valid for 5 minutes. A proof that reaches the server is audited either way. A wrong recovery key already fails to open the challenge in the browser, so that attempt sends nothing and leaves no entry.
- The proof resets the account's second factor. It grants no key: the handler still needs their password for `kek`. A handler who also lost the password uses the recovery key for its real purpose (above).

## 5. Report and messages

Decided: the report is sealed to the tenant, plus a reporter copy under the case-code key.

On submit, the reporter's browser does:
```
envelope = 0x01 || crypto_box_seal(caseKey, tenantPk)   // the version byte does the job of a version field
report   = 0x01 || nonce(24) || crypto_secretbox_easy(reportJson, nonce, caseKey)
```
and sends `lookupId`, `envelope` and `report`.

- Handlers open `envelope` with `tenantSk` to get `caseKey`, then read `report`. The reporter reads the same `report` with `caseKey` from the code. So "sealed to the tenant" seals the case key, and the content is stored once. **(proposed)** Sealing the full report twice would store every attachment twice for no gain.
- Follow-up messages, in both directions: `0x01 || nonce(24) || crypto_secretbox_easy(messageJson, nonce, caseKey)`, with a fresh random nonce each time.
- **Message chain.** Decided 2026-10-27. The report is message 0. Every message's JSON, inside the encryption, carries:
  ```
  seq   = seq of prev + 1                                  // report: 0
  prev  = crypto_generichash(32, stored ciphertext of the previous message)   // report: absent
  role  = "reporter" | "handler"
  ```
  The server cannot change these fields. Clients check the chain and warn about gaps, reordering or inserted messages. `role` inside the encryption stops the server from relabeling who wrote a message.
  - `prev` is written in the JSON as base64url without padding (43 characters). `seq` is a non-negative integer.
  - The client warns when the first message is not `seq` 0, a later message claims `seq` 0, `prev` matches no message of the case, `seq` is not the `seq` of `prev` plus one, or the same stored ciphertext appears twice. It shows the messages ordered by `seq`, not in the order the server returns them.
  - Two messages written at the same time share the same `prev`. Both are shown, ordered by `seq` and time, without a warning. The next message chains to the newest one its writer saw.
  - Not detected: removal of the newest messages (no client keeps state between visits), and removal of one branch of such a fork.
  - Not proven: which person wrote a message. Everyone holding `caseKey` (the reporter and every handler) can write as any role. The API still records the authenticated handler. Signatures (`crypto_sign`) would add only that, so they are not used and not on the list in section 1.
- Tenant key rotation only re-seals `envelope` and `notesEnvelope` per case.
- **Cases entered by a handler.** Decided 2026-11-01. A report taken by phone or in a meeting is entered by a handler. The handler's browser generates a case code and does what the reporter's browser does above, so the server sees a normal case. Message 0 carries `role = "handler"`. The code is handed to the reporter once, then forgotten. If the reporter declines it, nobody holds the code and the case runs through handlers only.
- **Internal notes.** Decided 2026-11-01. The reporter holds `caseKey`, so anything under it is readable with the case code. Notes for handlers only use a second key:
  ```
  notesKey      = randombytes_buf(32)                        // one per case
  notesEnvelope = 0x01 || crypto_box_seal(notesKey, tenantPk)
  note          = 0x01 || nonce(24) || crypto_secretbox_easy(noteJson, nonce, notesKey)
  ```
  The first handler to write a note creates `notesKey`. The API accepts `notesEnvelope` once per case; a handler who loses that race fetches it and uses that key. Notes sit outside the message chain and are never sent to the reporter. The server enforces that too, but the key is what protects them.

## 6. Files

Decided: files are encrypted in the browser.

- Each file gets its own random 32-byte `fileKey`. The file is encrypted with `crypto_secretstream_xchacha20poly1305` in 64 KiB chunks, the last chunk tagged `FINAL`, so truncation and reordering are detected. **(proposed)**
- File name, type, size, `fileKey` and the stream header go into the report or message JSON, so they are under `caseKey` too. The server sees only an opaque object, its size, and which report or message lists it.
- Stored file object: `0x01 || chunk_1 || … || chunk_n`, each chunk being the `crypto_secretstream` output for up to 64 KiB of padded plaintext plus 17 bytes. An empty file is one empty `FINAL` chunk. The reader derives the chunk count from the true size and rejects anything else.
- **Padding.** Decided 2026-10-27. Before encryption the file is padded with zero bytes to the Padmé length, which leaks only O(log log L) bits of the size at a cost of at most 12%:
  ```
  E = floor(log2(L)), S = floor(log2(E)) + 1, mask = 2^(E - S) - 1
  padded(L) = (L + mask) & ~mask
  ```
  Files of 0 or 1 bytes are not padded (`log2` is undefined there). The true size is in the encrypted JSON; the reader cuts the padding off.
- **Limits.** Decided 2026-10-27: 25 MiB per file, 100 MiB per message (the report counts as one). Enforced in the browser before encryption and by the API on the padded size, using the opaque file ids that a report or message lists next to its ciphertext. Can be raised later.
- **Metadata.** Decided 2026-10-27. Not crypto, but it identifies reporters.
  - JPEG, PNG and WebP are re-encoded in the browser through a canvas, which drops EXIF including GPS.
  - Other files (PDF, Office, HEIC outside Safari) cannot be cleaned reliably in the browser. The reporter app warns that documents can contain the author's name and suggests a screenshot or printing to PDF.
  - The file name defaults to "Anhang 1", "Anhang 2", …; the reporter can rename it. The original name is not kept.

## 7. Keys in memory

Decided: unlocked keys live in memory only; auto-lock after 15 minutes idle.

- Nothing secret goes to `localStorage`, `sessionStorage`, IndexedDB, cookies or the service worker. A page reload means unlocking again.
- Keys are held as `Uint8Array` in one module. Lock calls `memzero` on `kek`, `handlerSk`, every `tenantSk`, every `caseKey` and every `notesKey`, then drops the references. JavaScript gives no guarantee that copies are gone; this is best effort.
- The reporter app keeps `caseKey` only for the open session and never stores the case code.
- Web Crypto non-extractable keys are not used, because libsodium needs raw bytes. **(noted, not a goal)**

## 8. What the server stores

| Item | Form |
| --- | --- |
| Handler | email, `salt`, Argon2id params, hash of `authKey`, `handlerPk`, `wrappedHandlerSk`, TOTP secret |
| Tenant | `tenantPk`, one grant per handler, recovery `recoveryPk` and grant |
| Recovery proof | hash of the open challenge, for 5 minutes |
| Password reset | hash of the link token, for 1 hour, one use |
| Audit log | action, acting handler, case and file ids, time; 8 years, append-only, no IP |
| Case | hash of `lookupId`, `envelope`, `report`, `notesEnvelope`, timestamps, status |
| Message / file / note | ciphertext, size, timestamps, sender role |

Rate limits are held in process memory only, under an HMAC of the client with a key that changes daily, so no IP is stored.

Nothing in this table lets the server read content without a handler password, a recovery key or a case code. Notes also need a handler password or the recovery key; a case code is not enough.

## Open items

None. Section 3 still needs one measurement on a real low-end phone before 1.0.
