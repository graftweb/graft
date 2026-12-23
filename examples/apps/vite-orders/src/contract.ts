import { defineContract, event, method } from "@graftweb/app";

export interface Order {
  id: string;
  customer: string;
  total: number;
  overdue: boolean;
}

/** What the demo host provides (docs/design/04 §SDK.5). */
export const Demo = defineContract("demo", {
  methods: {
    listOrders: method<(query?: { overdue?: boolean }) => Order[]>(),
    getOrder: method<(id: string) => Order>(),
  },
  events: {
    orderChanged: event<{ id: string }>(),
    beforeDelete: event<{ id: string }, { await: true; cancelable: true }>({ await: true, cancelable: true }),
  },
});

/** What this app provides to the host and other apps. */
export const Orders = defineContract("orders", {
  methods: {
    count: method<() => number>(),
    select: method<(id: string) => void>(),
  },
  events: {
    selected: event<{ id: string }>(),
  },
});
