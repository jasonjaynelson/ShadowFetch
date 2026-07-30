# Native Messaging

Host name: `com.shadowfetch.companion`

## Message framing

Binary stdin/stdout:

1. `u32` little-endian payload length
2. UTF-8 JSON body (`NativeEnvelope`)

## Envelope

```ts
{
  v: 1,
  id: string,
  type: "ping" | "enqueue" | "list_queue" | …,
  payload?: unknown,
  error?: string,
  ts: number
}
```

## Chrome manifest example

Path (Linux): `~/.config/google-chrome/NativeMessagingHosts/com.shadowfetch.companion.json`

```json
{
  "name": "com.shadowfetch.companion",
  "description": "ShadowFetch Companion native messaging host",
  "path": "/absolute/path/to/shadowfetch-nm-host",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://YOUR_EXTENSION_ID/"
  ]
}
```

Find your unpacked id on `chrome://extensions`.

## Firefox manifest

Path (Linux): `~/.mozilla/native-messaging-hosts/com.shadowfetch.companion.json`

```json
{
  "name": "com.shadowfetch.companion",
  "description": "ShadowFetch Companion native messaging host",
  "path": "/absolute/path/to/shadowfetch-nm-host",
  "type": "stdio",
  "allowed_extensions": ["shadowfetch@local"]
}
```

`gecko.id` in the extension manifest must match.

## Windows

1. Write the JSON manifest to a stable path (e.g. `%LOCALAPPDATA%\shadowfetch\native-messaging\chrome\com.shadowfetch.companion.json`).
2. Create registry key:

`HKCU\Software\Google\Chrome\NativeMessagingHosts\com.shadowfetch.companion`

Default value = full path to the JSON file.

Repeat under `Chromium`, `Microsoft\Edge` as needed.

## Security

- Only listed extension IDs may connect.
- Host should not expose arbitrary shell execution beyond the download queue API.
- Prefer code-signed release binaries for distribution.
