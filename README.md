# Website Builder

[![Standalone verification](https://github.com/BarunIj/website-builder/actions/workflows/ci-standalone-verify.yml/badge.svg)](https://github.com/BarunIj/website-builder/actions/workflows/ci-standalone-verify.yml)

Website Builder is a local AI app builder for macOS, Windows, and Linux. It
ships its official templates with the desktop app and works with local models
or your own provider credentials. It is based on
[Dyad](https://github.com/dyad-sh/dyad) at
[`2213b02c46609ead2c83fc112c98b556e6b4404c`](https://github.com/dyad-sh/dyad/commit/2213b02c46609ead2c83fc112c98b556e6b4404c).

## Run locally

Use Node.js 24. CI uses Node.js 24.13.1, npm 11.8.0, and the lockfile-pinned
Electron Forge 7.11.2 and Electron 40.0.0.

```sh
git clone https://github.com/BarunIj/website-builder.git
cd website-builder
npm ci
npm start
```

In **Settings → Model Providers**, select Ollama or LM Studio and start the
server for your local model. For a hosted model, select its provider and enter
your own API key. Creating a project copies the selected official template
locally. Installing that project's dependencies still uses the package
registries, and the Mini Store template needs a Neon database connection.

## Build desktop packages

On the target operating system, run `npm ci`, then `npm run package` to
assemble the native app under `out/` or `npm run make` to build installers.
Forge rebuilds Electron native modules, including SQLite. Use a C/C++ toolchain
and Python for source builds. On macOS, install the Xcode Command Line Tools
(`xcode-select --install`). On Windows, install the Visual Studio Build Tools
C++ workload and Windows SDK. Linux installer builds also need `fakeroot`,
`dpkg`, and `rpm`.

[Releases](https://github.com/BarunIj/website-builder/releases) lists available
installers. CI verifies source on every push to `main`. The release and
platform-matrix workflows can be run manually.

## Privacy

The desktop app starts with Dyad hosted services, automatic release checks,
and PostHog disabled. This does not block provider requests you configure,
package registry access when installing dependencies, or documentation you
choose to open.

| Service                                      | Default behavior                                                                                                                                      |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api.dyad.sh`                                | Uses the bundled model catalog, templates, build approvals, and local time. Remote desktop config, MCP catalog, and Pro account lookups are disabled. |
| `engine.dyad.sh`                             | Pro gateway, quota, cloud sandbox, image, and web tool requests are disabled. Explicitly configured local gateway URLs remain available.              |
| `academy.dyad.sh`                            | Subscription status and billing are disabled.                                                                                                         |
| `oauth.dyad.sh`                              | Neon OAuth sign-in and refresh are disabled.                                                                                                          |
| `supabase-oauth.dyad.sh`                     | Hosted Supabase OAuth sign-in and refresh are disabled. Self-hosted Supabase uses its own endpoint.                                                   |
| `helpchat.dyad.sh`                           | The upstream help bot is disabled. Help links to this repository.                                                                                     |
| `upload-logs.dyad.sh`                        | Hosted session, log, and crash uploads are disabled. The upstream screenshot uploader also stays off. Screenshots can be pasted into an issue.        |
| `update.dyad.sh` and `api.dyad.sh/v1/update` | Upstream update feeds are unused. Optional stable updates and release notes look up this repository's GitHub releases.                                |

Set `WEBSITE_BUILDER_ENABLE_DYAD_SERVICES=true` to use the original hosted
integrations. Set `WEBSITE_BUILDER_ENABLE_RELEASE_CHECKS=true` to check for
release notes, and enable the Auto-update setting to install stable releases.
Beta builds can be downloaded from GitHub when available.

PostHog analytics require `WEBSITE_BUILDER_ENABLE_TELEMETRY=true`, an explicit
`WEBSITE_BUILDER_POSTHOG_PROJECT_KEY`, and in-app telemetry consent. Release
source-map uploads additionally require the release workflow's PostHog
opt-in, project ID, and upload credential.

## Development

```sh
npm ci --prefix testing/fake-llm-server
npm run fmt:check
npm run ts
npm test
```

See [contributing](CONTRIBUTING.md), [issues](https://github.com/BarunIj/website-builder/issues),
and the [vendor manifest](vendor/MANIFEST.md) for upstream pins.

## License

Code outside `src/pro` follows the [root license](LICENSE). Code in `src/pro`
follows its [Functional Source License](src/pro/LICENSE). The
[NOTICE](NOTICE) and the vendored repositories retain their upstream notices.
