<template><nav><NuxtLink id="to-home" to="/">home</NuxtLink> <NuxtLink id="to-a" to="/a">a</NuxtLink> <NuxtLink id="to-b" to="/b">b</NuxtLink> <NuxtLink id="to-item" to="/items/2?tab=x">item2</NuxtLink> <NuxtLink id="to-guard" to="/guard">guard</NuxtLink> <NuxtLink id="to-long" to="/long">long</NuxtLink>
<button id="back" @click="$router.back()">back</button><button id="replace-b" @click="$router.replace('/b')">replace b</button></nav>
<p id="where">{{ $route.fullPath }}</p><NuxtPage /></template>
