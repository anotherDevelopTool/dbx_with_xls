<script setup lang="ts">
defineProps<{
  mode: "single" | "all";
}>();
</script>

<template>
  <!-- Single-query Test Sheet icon: crisp sheet grid + Lucide-style outlined Play triangle -->
  <svg v-if="mode === 'single'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4" />
    <path d="M3 5v12a2 2 0 0 0 2 2h4.5" />
    <path d="M3 8.5h16" />
    <path d="M8.5 8.5V19" />
    <path d="M13 12.2a1.3 1.3 0 0 1 1.96-1.12l6.2 3.8a1.3 1.3 0 0 1 0 2.24l-6.2 3.8A1.3 1.3 0 0 1 13 19.8z" />
  </svg>

  <!-- All-queries Test Sheet icon: top sheet header/grid + Lucide-style outlined FastForward double-play triangles -->
  <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4.5H3z" />
    <path d="M3 6.8h18" />
    <path d="M9 3v6.5" />
    <path d="M15 3v6.5" />
    <path d="M3.5 13.7a1.15 1.15 0 0 1 1.74-.98l5.1 3.25a1.15 1.15 0 0 1 0 1.96l-5.1 3.25a1.15 1.15 0 0 1-1.74-.98z" />
    <path d="M13.5 13.7a1.15 1.15 0 0 1 1.74-.98l5.1 3.25a1.15 1.15 0 0 1 0 1.96l-5.1 3.25a1.15 1.15 0 0 1-1.74-.98z" />
  </svg>
</template>
