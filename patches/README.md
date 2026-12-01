# patches/

`patch-package` patches for third-party dependencies. They are applied by the
`postinstall` hook (`package.json`) and re-applied inside the Docker builder,
which copies this directory before `npm ci` (`COPY ./patches ./patches`).

Keep this directory tracked even when there is no patch: removing it breaks the
Docker build, since the `COPY` above cannot resolve a path that does not exist.

## Current patches

- `baileys+7.0.0-rc13.patch`
  - Ack top-level `<status>` stanzas (backport of WhiskeySockets/Baileys#2883).
  - Retry receipts from our own devices can arrive without a `recipient`, which
    left `remoteJid` undefined and crashed `relayMessage` ("error in sending
    message again"). `sendMessagesAgain` now resolves the chat per message id
    through the new optional `getMessageRemoteJid` socket config option, and
    skips the message when it can't.
- `libsignal+6.0.0.patch`
  - Stop printing `SessionEntry` objects on session open/close/removal: they
    contain private key material and ended up in container logs.
