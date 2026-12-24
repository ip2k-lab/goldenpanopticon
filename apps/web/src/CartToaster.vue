<script setup lang="ts">
import { Toaster } from 'vue-sonner';
import 'vue-sonner/style.css';
</script>
<template><Toaster position="bottom-right" class="cart-toaster" /></template>
<style>
[data-sonner-toaster].cart-toaster { --normal-bg: var(--surface-raised, #fbf3df); --normal-text: var(--ink, #302c29); --normal-border: var(--line, #b4a384); }
</style>
