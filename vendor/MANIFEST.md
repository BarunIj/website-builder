# Vendored repositories

| Local directory | Upstream | Snapshot | License in snapshot |
| --- | --- | --- | --- |
| `nextjs-template` | https://github.com/dyad-sh/nextjs-template.git | `b0e1da02114b6d4c5684b2329f8d7ed933295ca4` | Apache-2.0 ([LICENSE](nextjs-template/LICENSE)) |
| `react-vite-nitro` | https://github.com/dyad-sh/react-vite-nitro.git | `968160b4f0d477df1b84d14a68af92eff0b4e28c` | No license declaration in the snapshot |
| `portal-mini-store-template` | https://github.com/dyad-sh/portal-mini-store-template.git | `05e29f6b18d386d1690b37595800304d679a2274` | MIT in [package.json](portal-mini-store-template/package.json) |
| `supabase-management-js` | https://github.com/dyad-sh/supabase-management-js.git | `1d1d099da61f4876a77d6d3b7a273a0352cc207f` (package version `1.0.1`) | No license declaration in the snapshot |

The SDK remote has no `v1.0.1` or `1.0.1` tag. Its pinned source declares
`1.0.1`. The committed `dist/` contains the SDK entry points and types required
by the root file dependency. To regenerate them after updating the source:

```sh
npm ci --prefix vendor/supabase-management-js
npm run --prefix vendor/supabase-management-js build
```
