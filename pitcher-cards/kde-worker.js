// The KDE regions worked out off the page's thread: the Season Cards page's for a date range
// (SeasonRange.regions; a full season's take a second or more) and the Pitch Type Card page's
// for one pitch type (SeasonRange.typeRegions). Given {id, pitches, order} or {id, pitches,
// type}, answers {id, plots} (or {id, error}).
importScripts("card.js?v=33", "season-range.js?v=8");

self.onmessage = (ev) => {
  const { id, pitches, order, type } = ev.data;
  try {
    self.postMessage({ id, plots: type ? SeasonRange.typeRegions(pitches, type) : SeasonRange.regions(pitches, order) });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
