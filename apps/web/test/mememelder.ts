import { createApp, h, ref } from 'vue';
import Mememelder from '../src/Mememelder.vue';
import '../src/style.css';
import '../src/remix.css';
import { installFixture } from './mememelder-fixture';
installFixture();
createApp({
  setup() {
    const snapshot = ref('fixture-7');
    return () => h('main', [
      h('button', { onClick: () => snapshot.value = snapshot.value === 'fixture-7' ? 'fixture-8' : 'fixture-7' }, 'Fixture: switch snapshot'),
      h(Mememelder, { snapshot: snapshot.value }),
    ]);
  },
}).mount('#app');
