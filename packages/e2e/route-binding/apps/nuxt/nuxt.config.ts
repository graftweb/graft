export default defineNuxtConfig({ ssr: false, app: { head: { style: [{ innerHTML: ".tall{height:3000px}" }] } }, router: { options: { scrollBehaviorType: "auto" } } });
