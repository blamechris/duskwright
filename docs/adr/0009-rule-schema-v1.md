# ADR 0009 — Rule schema v1

- **Status:** Proposed
- **Relates to:** epic E3, issues #26, #28; ARCHITECTURE.md section 5

## Context

`src/rules/schema.ts` implements the `Rule` interface from ARCHITECTURE.md section 5. This ADR
records every place the implementation differs from that interface.

## Divergences

1. **`version: 1` is added to `Rule`.** Section 5 asks for a schema version field but does not put it
   in the interface. Every persisted record carries it, and `migrate(record)` accepts only version 1.
2. **`id` must be a UUID** (any version, case-insensitive). Section 5 says only "uuid".
3. **`scope.includeQuery` is rejected unless `scope.kind` is `exact`.** Section 5 says it is "only
   meaningful for `exact`"; v1 refuses to store it elsewhere.
4. **Scope values are validated per kind.** `origin` must be exactly an http(s) origin, `prefix` an
   http(s) origin plus path without query or fragment, `exact` an http(s) URL, `pattern` a non-empty
   string. Only http and https scopes are accepted. Patterns are globs where `*` matches any run of
   characters; regex patterns are not supported in v1.
   A `prefix` value must include the path (`https://a.com/` is accepted, `https://a.com` is
   rejected; use the `origin` kind for a whole origin). Pattern globs match against the normalized
   URL href (fragment removed) and are not themselves normalized, so `:443` in a pattern never
   matches. Pattern length is capped at 2048 characters. A pattern must also pin the scheme (`http://` or
   `https://`) and the host, which is fully literal (has a dot, or is `localhost`; no `@`), followed by `/`. A glob `*` also
   matches `/`, `?` and `@`, so a wildcard in or before the host could match another site:
   `*`, `https://bank.example*` and `https://*.example.com/*` are refused (use `origin` for a whole
   site). Existing stored patterns that fail this become `invalid` and stop applying; they are not deleted.
5. **`frameUrl`, when present, must be an http(s) URL.**
6. **`selector` gets a structural check only**: non-empty, at most 4096 characters, no control
   characters, balanced brackets, parentheses and quotes. Whether it is valid CSS is not checked at the
   storage boundary because that needs a DOM.
7. **`selectorMeta.expectedMatches` must be an integer from 1 to 1000** (a larger value disables the
   over-match check in practice); `confidence` a number from 0 to 1.
8. **`params` values must be finite numbers.** Keys are not restricted to brightness, contrast,
   sepia and grayscale.
9. **Unknown top-level fields are dropped** when a record is validated.

## Storage layout

One `chrome.storage.local` key per rule, `duskwright.rule.<id>`, so that tabs saving different rules
concurrently cannot overwrite each other. Not specified in section 5; chosen to avoid a shared
read-modify-write of a rule list.
