// What the simulated host at /__graft/dev offers this app while you develop it.
export default {
  methods: {
    "demo.greet": (appId: string) => `Hello, ${appId}!`,
  },
  context: { params: {}, locale: "en" },
};
