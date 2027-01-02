# Versioning

## Generated from the API document

The client is generated from the Tempora API's own OpenAPI document. `spec/openapi.json` is a copy of
that document, taken at an API release, and `spec/SOURCE` records its API version, the release tag it matches and its sha256.
`npm run generate` reads it and the API's MCP tool list (`spec/tools.json`). From them it writes `typescript/llms.txt`
and, in `typescript/src/generated/`, the types, the answer schemas and the MCP tool list. Nothing in `typescript/src/generated/` is
written by hand. The checks fail if the document does not match `spec/SOURCE`, or if the generated files
differ from what the document produces.

A wrong or missing shape is fixed in the API's document, and the client is regenerated from it. It is
never patched by hand here.

## `API_VERSION`

The package exports `API_VERSION`, the API version the client was generated from:

```ts
import { API_VERSION } from '@temporalabs/client'

console.log(`client generated for the Tempora API ${API_VERSION}`)
```

## Answers only grow within an API version

Within one API version, the API only adds: new optional inputs, new answer fields, new calls. The API's
changelog records this promise. The client tolerates answer fields it does not know yet: they are left on
the body, not refused. Open lists, such as request and step states, gate ids, error codes and step kinds,
are typed as their known values or any string, so a value added later still reads.

There are two exceptions. The events of `agent.interactions.stream` and the venue and component entries of the catalog are
checked against a closed list of fields: one with a field the client does not know reads as `unreadable_answer`, and a
stream ends there. Read the interaction by its id to get the answer.

The other is a step's `payload`. It goes to the owner's wallet, so the checks before signing refuse a payload
field they do not know. A field the API adds to a payload later is refused until the client is updated to read it.

Some objects allow fields beyond their named ones (the EIP-712 `domain`, for example). Their types carry
an index signature, so a misspelled field name type-checks as `unknown` instead of failing: read such
fields deliberately.

## Version numbers

The client has its own version, separate from the API's. `API_VERSION` says which API version a client
speaks; the package version says which release of the client it is. Before `1.0.0`, a minor version
(`0.2.0`) may change the client's interface, and a patch version (`0.1.1`) normally does not.

**`0.2.6` is an exception: it breaks every caller of `0.2.5`.** Every call has a new name and the old names are gone.
A range such as `^0.2.5` or `~0.2.5` installs `0.2.6` on the next update, so pin `0.2.5` exactly until your code uses the
new names. The MCP client of an earlier version no longer works, whatever you pin, because
the API's tools already have their new names. The [changelog](../CHANGELOG.md) has the full table.

| client | speaks the Tempora API |
|---|---|
| `0.1.0` | `0.1.2` |
| `0.1.1` | `0.1.3` |
| `0.1.2` | `0.1.4` |
| `0.1.3` | `0.1.5` |
| `0.1.4` | `0.1.6` |
| `0.2.0` | `0.2.0` |
| `0.2.1` | `0.2.0` |
| `0.2.2` | `0.2.2` |
| `0.2.3` | `0.2.3` |
| `0.2.4` | `0.2.4` |
| `0.2.5` | `0.2.5` |
| `0.2.6` | `0.2.6` |
| `0.2.7` | `0.2.7` |
| `0.2.8` | `0.2.8` |

## Release tags

Each release is tagged `vX.Y.Z` on this repository, and the tag is that version's source. The first is `v0.1.0`.
The TypeScript package is published to npm as `@temporalabs/client` at the same version, under npm's `latest`. Only a
release tag on `main` is published: a prerelease tag such as `v0.2.2-rc.1` never is. A release is published only
when its version is above the one npm's `latest` names, checked when the publish run starts and again just before
it publishes, so `latest` never moves back. The Python package is not
on PyPI: it installs from the tag, starting with `v0.1.1`, the first release that has it. See
[Install](../README.md#install).

What changed in each release is in the [changelog](../CHANGELOG.md).
