import {mountTally} from './tally-model.mjs';

const figure = document.querySelector('.hero-figure');
const canvas = document.getElementById('tally-canvas');
const controls = figure.querySelector('.tally-controls');
const toggle = document.getElementById('toggle-tally');
const reset = document.getElementById('reset-tally');
const hint = figure.querySelector('.tally-hint');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
let wantsModel = !reduceMotion.matches;
let model;
let supported = true;

function updateView() {
  const visible = wantsModel && canvas.dataset.ready === 'true';
  figure.dataset.view = visible ? 'model' : 'still';
  canvas.tabIndex = visible ? 0 : -1;
  canvas.setAttribute('aria-hidden', String(!visible));
  controls.hidden = !supported || (model ? canvas.dataset.ready !== 'true' : !reduceMotion.matches);
  toggle.textContent = visible ? '查看静态图' : '查看 3D';
  reset.hidden = hint.hidden = !visible;
}

function selectView(active) {
  wantsModel = active;
  if (active && !model) {
    try { model = mountTally(canvas); }
    catch { model = null; }
    if (!model) supported = false;
  }
  updateView();
}

new MutationObserver(updateView).observe(canvas, {attributes:true, attributeFilter:['data-ready']});
toggle.addEventListener('click', () => selectView(figure.dataset.view !== 'model'));
reset.addEventListener('click', () => model?.reset());
reduceMotion.addEventListener('change', event => selectView(!event.matches));
selectView(wantsModel);
