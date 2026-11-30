// The relay maps TCP 127.0.0.1:8787 to /run/sbrain/llm.sock.
export const RELAY_PORTS = { llm: 8787, gate: 8788 } as const;
