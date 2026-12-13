# Documentation index

**MoRemote CLI**: independent optional `moremote-cli` repository/command,
public npm `@moxuli/moremote`, over unmodified Paseo. See [STATE](STATE.md)
for the public release and the separate host, device and cloud acceptance records.

- [0.1.17 release notes](releases/v0.1.17.md)
- [0.1.16 release notes](releases/v0.1.16.md)
- [Current state and external gates](STATE.md)
- [Architecture](specs/01-architecture.md)
- [Encrypted delivery contract v1](specs/02-encrypted-delivery.md)
- [Relay HTTP contract v1](specs/03-api-contract.md)
- [Endpoint controls, occurrences and receipt lifecycle](specs/04-control-and-receipt-lifecycle.md)
- [Endpoint and lifecycle behavior](specs/05-endpoint-and-lifecycle.md)
- [Managed updates and compatibility](specs/06-managed-updates.md)
- [Public release operator and receiver verification](releasing.md)
- [Managed-update decision](decisions/0001-managed-updates.md)
- [Event-driven delivery and notification actions](decisions/0002-event-driven-delivery.md)
- [Managed-update implementation plan](plans/2026-11-10-managed-updates.md)
- [Paseo startup ownership](plans/2026-12-12-paseo-startup.md)
- [Configuration registry](configuration.md)
- [Conventions](conventions.md)
- [Implementation plan](plans/2026-11-10-notification-delivery.md)
- [Changelog](../CHANGELOG.md)

02/03/04 are independently carried relay-v1 contract copies, not sibling runtime dependencies. Public known-answer fixtures are vectors/envelope-v1.json (independent Node hkdfSync/createCipheriv reference) and vectors/bearer-v1.json (canonical bearer text hashing). Endpoint implementation uses standard WebCrypto.
