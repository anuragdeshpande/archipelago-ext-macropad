# Contributing to archipelago-ext-macropad

## Tests-First (TDD) & Security Validation Gate

1. **Validate baseline tests first** before refactoring: run `cargo test --locked` (Rust) and/or `swift test` (Swift).
2. **Write tests at public seams first** (`red -> green`) for every bug fix, feature, or security hardening change, including boundary/adversarial inputs in `tests/security_conformance_tests.rs` or `Tests/.../SecurityConformanceTests.swift`.
3. **Keep modules lean**: target `<350-400` lines per file (`<=500` line ceiling), zero Swift `as!` force casts, and zero production Rust `.unwrap()` / `.expect()` panics.
4. **Zero cloud CI runners**: all `.github/workflows/*.yml` files must target `[self-hosted, ...]` runners with 40-char SHA-pinned Actions and top-level `permissions: contents: read`.
5. **Run the extension security auditor** before release/handoff:
   ```bash
   python3 ../archipelago-universal/scripts/security/extension_security_audit.py --repo . --write
   ```
