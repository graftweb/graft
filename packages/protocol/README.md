# @graftweb/protocol

> For SDK implementers and tooling. Apps and hosts import what they need from `@graftweb/app` and `@graftweb/host`, which re-export the contract helpers, `GraftError` and the shared types; the wire messages, links and stream encoding here may change between releases.

What hosts and apps share: `GraftError` and its codes, `Source`, names and access lists, `transfer`, typed contracts, the wire messages, and the manifest's types, JSON Schema and validation.

```ts
import { defineContract, method, event } from "@graftweb/protocol";   // also re-exported by @graftweb/app

export const Erp = defineContract("erp", {
  methods: { getOrder: method<(id: string) => Order>() },
  events: { orderChanged: event<{ id: string }>() },
});
```

`manifestSchema` is the JSON Schema of `graft.json` (`https://graft.dev/schema/graft.v1.json`); `validateManifest(json)` returns the resolved manifest and its issues. See [graft.json](../../docs/guide/manifest.md) and [methods and events](../../docs/guide/methods-and-events.md).
