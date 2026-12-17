'use strict';
window.ProgramTimeline = {
  signature(list) { return JSON.stringify({ id: list.id, name: list.name, clips: list.clips }); },
  chapterAt(chapters, time) {
    let index = 0;
    for (let i = 0; i < chapters.length; i++) { if (time >= chapters[i].offset) index = i; else break; }
    return chapters.length ? index : -1;
  },
  resumeTime(chapters, cursor, playlistId) {
    if (!cursor || cursor.playlistId !== playlistId) return 0;
    const chapter = chapters.find(c => c.clipId === cursor.clipId);
    return chapter ? chapter.offset + Math.max(0, Math.min(chapter.duration - .01, cursor.time - chapter.sourceStart)) : 0;
  }
};
