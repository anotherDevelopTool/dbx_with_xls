<script setup lang="ts">
defineProps<{
  direction: "export" | "import";
}>();
</script>

<template>
  <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <!-- Spreadsheet page outline (bottom-right open for directional arrow) -->
    <path d="M7 6V4.2C7 3.09543 7.89543 2.2 9 2.2H18.2C19.3046 2.2 20.2 3.09543 20.2 4.2V11.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
    <path d="M7 16V18C7 19.1046 7.89543 20 9 20H11.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
    <!-- Subtle spreadsheet grid -->
    <path d="M13.2 6.8H17.5M13.2 10.6H17.5M15.4 3.8V11.2" stroke="currentColor" stroke-opacity="0.45" stroke-width="1.4" stroke-linecap="round" />
    <!-- Excel "X" badge -->
    <rect x="2" y="6" width="10" height="10" rx="2" fill="currentColor" />
    <path d="M5 9L9 13M9 9L5 13" stroke="white" stroke-width="1.7" stroke-linecap="round" />
    <!-- Directional arrow: export (outward right) / import (inward left) -->
    <path v-if="direction === 'export'" d="M14 17.5H21.2M18.4 14.7L21.2 17.5L18.4 20.3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    <path v-else d="M21.2 17.5H14M16.8 14.7L14 17.5L16.8 20.3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
</template>
