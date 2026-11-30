# systemd units (DRAFT)

**Draft placeholders. Nothing installs these yet and they have never run.** They record the per-unit user,
network and hardening shape from ARCHITECTURE.md §3.2 so that it is reviewed with the code. Full hardening,
`.socket` units, `tmpfiles.d`, `LoadCredentialEncrypted=` wiring and `sbrain-dock`/`sbrain-halt` arrive in M4
(ROADMAP.md §15.5); M0 spike (a) may change the socket layout.

Every unit carries the baseline `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`,
`NoNewPrivileges=yes`, empty `CapabilityBoundingSet=`, `SystemCallFilter=@system-service`, `MemoryMax=` and
`OTEL_SDK_DISABLED=true` (§13.1). The runner adds `PrivateNetwork=yes`, `RestrictAddressFamilies=AF_UNIX`,
`InaccessiblePaths=/run/sbrain-dock` and `BindReadOnlyPaths=/run/sbrain/agent`.

Still to write (D-53): one `.socket` unit per server socket (`gate-orch.sock`, `gate-cockpit.sock`,
`gate-owner.sock`, `gate-agent.sock`, `llm.sock`, `halt.sock`), `/run/sbrain` from `tmpfiles.d` (never
`RuntimeDirectory=`), `sbrain-dock`, `sbrain-halt`, and the backup, restore-test and heartbeat timers.
`MemoryMax=` values are `[ASSUMPTION]` placeholders.
