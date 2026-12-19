import { h } from 'vue';
import DefaultTheme from 'vitepress/theme';
import FlovenDiagram from './FlovenDiagram.vue';
import HeroCodePreview from './HeroCodePreview.vue';
import HomeSections from './HomeSections.vue';
import './brand.css';

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      'home-hero-image': () => h(HeroCodePreview),
    });
  },
  enhanceApp({ app }: { app: { component: (name: string, comp: unknown) => void } }) {
    app.component('FlovenDiagram', FlovenDiagram);
    app.component('HomeSections', HomeSections);
  },
};
