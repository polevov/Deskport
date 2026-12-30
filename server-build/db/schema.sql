-- Схема базы данных PostgreSQL для серверной части «Дескпорт»
-- Применение: psql -h 127.0.0.1 -U deskport_admin -d deskport -f schema.sql

CREATE TABLE IF NOT EXISTS console_accounts (
  id SERIAL PRIMARY KEY,
  uid TEXT NOT NULL UNIQUE,
  username TEXT,
  password_hash TEXT,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'admin',
  seeded BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS console_sessions (
  id SERIAL PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  owner_uid TEXT NOT NULL,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  account_type TEXT NOT NULL DEFAULT 'console_admin',
  account_id INTEGER,
  expires_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS access_groups (
  id SERIAL PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  access_type TEXT NOT NULL DEFAULT 'restricted',
  allow_cross_group BOOLEAN NOT NULL DEFAULT FALSE,
  default_permissions JSONB NOT NULL DEFAULT '{"remoteControl":true,"fileTransfer":true,"clipboard":true,"audio":false,"restartDevice":false,"recordSession":true,"tunnelTcp":false}'::jsonb,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_groups (
  id SERIAL PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  network_zone TEXT NOT NULL DEFAULT 'corp-lan',
  relay_server TEXT NOT NULL DEFAULT 'relay.corp.local:21117',
  require_2fa BOOLEAN NOT NULL DEFAULT FALSE,
  unattended_password_enc TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rustdesk_users (
  id SERIAL PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  username TEXT NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT,
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'active',
  access_group_id INTEGER REFERENCES access_groups(id) ON DELETE SET NULL,
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  note TEXT NOT NULL DEFAULT '',
  last_active_at TIMESTAMP DEFAULT NOW(),
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS devices (
  id SERIAL PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  rustdesk_id TEXT NOT NULL,
  hostname TEXT NOT NULL,
  os TEXT NOT NULL DEFAULT 'Windows 11 Pro',
  ip_address TEXT NOT NULL DEFAULT '10.10.0.10',
  status TEXT NOT NULL DEFAULT 'online',
  device_group_id INTEGER REFERENCES device_groups(id) ON DELETE SET NULL,
  assigned_user_id INTEGER REFERENCES rustdesk_users(id) ON DELETE SET NULL,
  client_version TEXT NOT NULL DEFAULT '2.0.0.2',
  tags TEXT NOT NULL DEFAULT '',
  unattended_password_enc TEXT,
  last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Идемпотентная миграция для VNC/RFB-контура Дескпорт
ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS unattended_password_enc TEXT;
ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS vnc_port INTEGER NOT NULL DEFAULT 5950;
ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS silent_mode BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS auto_update_agents BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE devices ADD COLUMN IF NOT EXISTS unattended_password_enc TEXT;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS vnc_port_override INTEGER;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS agent_cert_fingerprint TEXT NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN IF NOT EXISTS user_full_name TEXT NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN IF NOT EXISTS inventory_number TEXT NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_update_status TEXT NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_update_error TEXT NOT NULL DEFAULT '';
ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_update_at TIMESTAMP;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_session_at TIMESTAMP;

CREATE TABLE IF NOT EXISTS remote_sessions (
  id SERIAL PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,
  owner_uid TEXT NOT NULL,
  operator_username TEXT NOT NULL,
  operator_display_name TEXT NOT NULL DEFAULT '',
  operator_user_id INTEGER,
  device_db_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
  device_code TEXT NOT NULL,
  hostname TEXT NOT NULL,
  ip_address TEXT NOT NULL,
  vnc_port INTEGER NOT NULL DEFAULT 5950,
  transport TEXT NOT NULL DEFAULT 'web',
  status TEXT NOT NULL DEFAULT 'ticket_issued',
  ticket_hash TEXT NOT NULL UNIQUE,
  can_control BOOLEAN NOT NULL DEFAULT TRUE,
  can_clipboard BOOLEAN NOT NULL DEFAULT TRUE,
  can_file_transfer BOOLEAN NOT NULL DEFAULT FALSE,
  can_audio BOOLEAN NOT NULL DEFAULT FALSE,
  can_restart BOOLEAN NOT NULL DEFAULT FALSE,
  require_approval BOOLEAN NOT NULL DEFAULT FALSE,
  end_reason TEXT NOT NULL DEFAULT '',
  bytes_transferred INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMP NOT NULL,
  started_at TIMESTAMP,
  ended_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS access_policies (
  id SERIAL PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  access_group_id INTEGER NOT NULL REFERENCES access_groups(id) ON DELETE CASCADE,
  device_group_id INTEGER NOT NULL REFERENCES device_groups(id) ON DELETE CASCADE,
  permission_level TEXT NOT NULL DEFAULT 'rw',
  can_control BOOLEAN NOT NULL DEFAULT TRUE,
  can_file_transfer BOOLEAN NOT NULL DEFAULT TRUE,
  can_clipboard BOOLEAN NOT NULL DEFAULT TRUE,
  can_audio BOOLEAN NOT NULL DEFAULT FALSE,
  can_restart BOOLEAN NOT NULL DEFAULT FALSE,
  require_approval BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS access_policies_owner_group_device_idx
  ON access_policies (owner_uid, access_group_id, device_group_id);

CREATE TABLE IF NOT EXISTS audit_events (
  id SERIAL PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION deskport_prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only: % is forbidden', TG_OP;
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'audit_events_append_only'
      AND tgrelid = 'audit_events'::regclass
  ) THEN
    CREATE TRIGGER audit_events_append_only
      BEFORE UPDATE OR DELETE ON audit_events
      FOR EACH ROW
      EXECUTE FUNCTION deskport_prevent_audit_mutation();
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS poc_gates (
  id SERIAL PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  auto_verified BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS poc_gates_owner_code_idx
  ON poc_gates (owner_uid, code);

CREATE TABLE IF NOT EXISTS workspace_settings (
  id SERIAL PRIMARY KEY,
  owner_uid TEXT NOT NULL UNIQUE,
  default_device_group_id INTEGER REFERENCES device_groups(id) ON DELETE SET NULL,
  ignore_agent_group_code BOOLEAN NOT NULL DEFAULT FALSE,
  auto_update_agents BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
