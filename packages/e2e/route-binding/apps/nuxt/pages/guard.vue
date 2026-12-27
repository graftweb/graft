<script setup>
onBeforeRouteLeave(() => !!window.__allow);
</script>
<template><p id="guard">guarded</p></template>
