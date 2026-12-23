# @graft/protocol

What hosts and apps share: `GraftError` and its codes, `Source`, names and access lists, `transfer`, typed contracts, the wire messages, and the manifest's types, JSON Schema and validation.

```ts
import { defineContract, method, event } from "@graft/protocol";   // also re-exported by @graft/app

export const Erp = defineContract("erp", {
  methods: { getOrder: method<(id: string) => Order>() },
  events: { orderChanged: event<{ id: string }>() },
});
```

`manifestSchema` is the JSON Schema of `graft.json` (`https://graft.dev/schema/graft.v1.json`); `validateManifest(json)` returns the resolved manifest and its issues. See [graft.json](../../docs/guide/manifest.md) and [methods and events](../../docs/guide/methods-and-events.md).
