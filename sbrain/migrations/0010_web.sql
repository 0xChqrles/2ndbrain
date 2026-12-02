-- 0010: the web cockpit (M3, issue #44; INTERFACE.md §11.1; as built: D-200 to D-206). Forward-only; never edit once
-- applied.
--
-- A phone or laptop is paired once from the CLI (`sbrain cockpit pair` prints a one-time link); opening the link
-- makes a device record and a session cookie. Only hashes of the cookie token and of the pairing code are stored.
-- Web push subscriptions belong to a device and die with it.

CREATE TABLE web_pairing_codes (
  code_hash  bytea PRIMARY KEY CHECK (length(code_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  device_id  uuid                                                          -- the device the code made
);

CREATE TABLE web_devices (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  token_hash   bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),     -- sha256 of the session cookie
  csrf_token   text NOT NULL CHECK (csrf_token ~ '^[A-Za-z0-9_-]{43}$'),  -- per-device form token (not a credential)
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at   timestamptz
);

CREATE TABLE web_push_subscriptions (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  device_id  uuid NOT NULL REFERENCES web_devices,
  endpoint   text NOT NULL UNIQUE CHECK (endpoint ~ '^https://' AND length(endpoint) <= 2000),
  p256dh     text NOT NULL CHECK (length(p256dh) BETWEEN 80 AND 100),      -- base64url, 65-byte uncompressed P-256 point
  auth       text NOT NULL CHECK (length(auth) BETWEEN 16 AND 30),        -- base64url, 16-byte secret
  created_at timestamptz NOT NULL DEFAULT now(),
  last_ok_at timestamptz,
  failures   int NOT NULL DEFAULT 0
);

-- Conversations started from the cockpit (`app`). The thread holds the owner session that marks the owner as busy
-- (the notifier's implicit `deep`, §11.3) for as long as it is open; each Lead turn runs under a session of its own.
ALTER TABLE threads DROP CONSTRAINT threads_surface_check;
ALTER TABLE threads ADD CONSTRAINT threads_surface_check CHECK (surface IN ('chat', 'attach', 'remote', 'app'));
ALTER TABLE threads ADD COLUMN session_id uuid REFERENCES sessions;
