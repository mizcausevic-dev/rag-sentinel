# Security policy

## Reporting a vulnerability

Contact the repository maintainer privately using the contact address in [package.json](./package.json). Use the subject “RAG Sentinel security report”. Avoid public issues for unresolved security concerns. Include the affected revision, expected and observed behavior, impact and a minimal example using synthetic data. Omit credentials, personal information and private vault records.

## Supported code

Report issues against the current main branch. This reference API has no supported npm distribution. Review the authentication settings in the [README](./README.md) before starting it. Use only synthetic data in local demos.

## Deployment limits

A detector can miss sensitive text. Review candidate chunks before indexing. The mock vault is for loopback demos. Real-vault reveal through HTTP is disabled. Server-configured principals limit access to vaults and fields. An uploaded Decision Card alone cannot establish trusted approval. Review the provider contract and identity, audit, retention and deletion controls before any real-data deployment.
