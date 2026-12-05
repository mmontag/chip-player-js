import React, { useCallback, useContext } from 'react';
import { UserContext } from './UserProvider';
import { Link } from 'react-router-dom';

export default function Announcements() {
  const { updateSettings } = useContext(UserContext);
  const setTheme = useCallback((theme) => {
    updateSettings({ theme });
  }, [updateSettings]);

  return (
    <div className="Announcements" style={{maxWidth: 544 }}>
      <p style={{font: 'var(--fontPxPlusChipPlayer)', whiteSpace: 'pre-wrap'}}>
{`╔═════════════════╗
║   What's New    ║
╚═════════════════╝
`}
      </p>
      <h3>2026-12-03</h3>
      <p>
        Added external catalog support, starting with <Link to="/browse/modarchive.org">modarchive.org</Link> — bringing 177,000+ MOD, XM, IT, and S3M tracker modules to the catalog.
      </p>
      <h3>2026-11-11</h3>
      <p>
        Added <Link to="/browse/Famitracker Forum Archive (NSF)">Famitracker Forum Archives</Link> with 20k new NSF songs.
      </p>
      <h3>2026-10-15</h3>
      <p>
        Added <Link to="/browse/Nintendo Game Boy Advance">Game Boy Advance</Link> support with 22,000 new tunes.
      </p>
      <h3>2026-10-07</h3>
      <p>
        Imported the full October 2026 <Link to="/browse/VGM Rips">VGM Rips</Link> archive, organized for easy browsing. This brings 70,000 new songs to the catalog.
      </p>
      <h3>2026-10-04</h3>
      <p>
        Restructured the <Link to="/browse/vgmusic.com MIDI">vgmusic.com MIDI</Link> catalog for improved browsing.
      </p>
      <h3>2026-09-20</h3>
      <p>
        Added a piano roll visualizer for MIDI files. Includes harmonic analysis and a "wide screen" mode.
      </p>
      <h3>2026-09-02</h3>
      <p>
        Explore your top tracks and global trends in the new <Link to="/top">Top Charts</Link> tab.
      </p>
      <h3>2026-08-20</h3>
      <p>
        2400 piano recordings transcribed with <a href="https://github.com/yujia-yan/transkun" target="_blank">Transkun V2</a>.
      </p>
      <p>
        <Link to="/browse/MIDI/Radiohead/Christopher%20O'Riley%20plays%20Radiohead%20-%20True%20Love%20Waits">Radiohead</Link> -{' '}
        <Link to="/browse/MIDI/Bruce%20Hornsby%20&%20The%20Range/Solo%20Concerts%20(Vanguard,%202014)">Bruce Hornsby</Link> -{' '}
        <Link to="/?q=pascal+roge">Pascal Rogé</Link> -{' '}
        <Link to="/?q=idil+biret">Idil Biret</Link> -{' '}
        <Link to="/?q=larrocha">Alicia de Larrocha</Link> -{' '}
        <Link to="/?q=ashkenazy">Vladimir Ashkenazy</Link>
      </p>
      <p>
        Composers:{' '}
        <Link to="/browse/Classical%20MIDI/Bach">Bach</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Beethoven">Beethoven</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Chopin">Chopin</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Debussy">Debussy</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Gershwin">Gershwin</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Glass">Glass</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Griffes">Griffes</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Kapustin">Kapustin</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Ornstein">Ornstein</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Poulenc">Poulenc</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Prokofiev">Prokofiev</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Rachmaninoff">Rachmaninoff</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Ravel">Ravel</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Satie">Satie</Link> -{' '}
        <Link to="/browse/Classical%20MIDI/Scriabin">Scriabin</Link>
      </p>
      <h3>2026-06-15</h3>
      <p>
        ——— <a target="webring" href="https://sephlow.net/chiptune"><b>Chiptune Webring</b></a> ———<br/>
        [ <a target="webring" href="https://sephlow.net/chiptune?action=previous">prev</a> •{' '}
        <a target="webring" href="https://sephlow.net/chiptune?action=random">random</a> •{' '}
        <a target="webring" href="https://sephlow.net/chiptune?action=next">next</a> ]
      </p>
      <h3>2026-03-27</h3>
      <p>
      Commodore 64 SID has arrived with 60708 songs from the amazing HVSC (<Link to="/browse/High Voltage SID Collection">High Voltage SID Collection</Link>). <Link to="/?q=2SID">2SID</Link> and <Link to="/?q=3SID">3SID</Link> are supported.
      </p>
      <h3>2026-03-11</h3>
      <p>
        Fixed MIDI parsing for unusual files (e.g. XMI2MIDI conversions like{' '}
        <Link to="/browse/Game%20MIDI/Theme%20Hospital%20(PC%E2%88%95DOS,%201997)/">Theme Hospital</Link>{' '}
        and <Link to="/browse/Game MIDI/Transport Tycoon Deluxe (PC∕DOS, 1995)">Transport Tycoon</Link>).
      </p>
      <h3>2026-02-14</h3>
      <p>
        Files with special characters (%#?...) no longer break things.
        Songs now addressed by content hash to reduce the chance of broken links.
      </p>
      <h3>2026-01-15</h3>
      <p>
        Hosting has been migrated from Github Pages to a real server.
        Catalog metadata migrated to SQLite. Enables OpenGraph previews for shared links (<span
        className="inline-icon icon-copy"></span>) such as <a
        href="https://chiptune.app/?play=m92YDS9V">https://chiptune.app/?play=m92YDS9V</a>.
      </p>
      <h3>2025-12-13</h3>
      <p>
      Added <Link to="/browse/keygenmusic.org">Keygenmusic.org</Link> to the catalog. (5085 tunes)<br/>
        3396 xm,
        1093 mod,
        254 it,
        130 v2m,
        110 mid,
        94 s3m,
        5 nsf,
        3 spc.
      </p>
      <h3>2025-09-17</h3>
      <p>
        Player settings can now be persisted across songs/sessions.<br/>
        Click the pushpin<span className="inline-icon icon-pin-up"/>to lock values.
      </p>
      <h3>2025-08-20</h3>
      <p>
        Fixed a longstanding iOS/Safari SoundFont initialization bug.
      </p>
      <h3>2025-07-16</h3>
      <p>
        Migrated to a new hosting provider. <br/>
        Chip Player JS is now supported by <a href="https://m.do.co/c/fb2d6eb51d7b">Digital Ocean</a>.
      </p>
      <h3>2025-06-25</h3>
      <p>
        Added <Link to="/browse/MIDI Datasets">MIDI Datasets</Link> to the catalog. (10475 tunes)<br/>
        Piano performances transcribed to MIDI using machine learning.<br/>
      </p>
      <h3>2025-05-02</h3>
      <p>
        Improved audio playback for Android and iOS devices.
      </p>
      <h3>2025-04-01</h3>
      <p>
        Added Theme to Global Settings, persisted in Firebase.<br/>
        Switched to upstream FluidLite - I'm now contributing to the project.
        For example, <a href="https://github.com/divideconcept/FluidLite/pull/59">stereo chorus</a>.
      </p>
      <h3>2025-03-09</h3>
      <p>
        Improved N64 (usflib) player performance.<br/>
        Playback startup is much faster.<br/>
        Added <Link to="/browse/The%20Module%20Collection">The Module Collection</Link> to the catalog. (6000 oldskool mods)<br/>
      </p>
      <h3>2025-02-24</h3>
      <p>
        Added <Link to="/browse/Battle%20of%20the%20Bits">Battle of the Bits</Link> to the catalog. (2356 tunes so far)<br/>
        Added <Link to="/browse/Nintendo%20Game%20Boy">Nintendo Game Boy</Link> (.gbs) to the catalog. (1559 + 39 homebrew)<br/>
      </p>
      <h3>2025-02-16</h3>
      <p>Experimental: themes. Try out <a onClick={() => setTheme('winamp')}>Winamp theme</a> or switch back to <a onClick={() => setTheme('msdos')}>MSDOS</a>.</p>
      <h3>2025-01-25</h3>
      <p>
        Updated game-music-emu from a 2018 fork to the latest upstream (0.6.4). Among other things, this adds support for glitched SPC files (i.e. from <Link to="/browse/Contemporary/SNES%20Romhacks%20(SPC)">SMWCentral romhacks</Link>).
        <br/><br/>
        New for Game Music Emu player settings:<br/>
        - stereoWidth (now built into game-music-emu)<br/>
        - disableEcho (for SNES)
      </p>
      <h3>2025-01-20</h3>
      <p>
        Added song list keyboard interaction.
        Use arrow keys to navigate, enter to play, and double click to play.
        Upgraded Favorites tab to a virtualized list.
        And added Winamp-style "list view" affordances. This includes:
        <br/><br/>
        - click to select a row (the "cursor")<br/>
        - press arrow keys to move cursor up/down<br/>
        - double click to play/navigate cursor<br/>
        - press enter to play/navigate cursor<br/>
        - restore scroll position and cursor when navigating back<br/>
        - backspace to navigate back<br/>
        - press a letter to jump to the first song starting with that letter<br/>
      </p>
      <h3>2024-07-16</h3>
      <p>
        Migrate all players to load file data from the Emscripten heap (instead of stack). This fixes playback for the largest files in the catalog, e.g. <a href="?play=Contemporary/AM4N/crystal_guardian.vgm">VGM files north of 5 MB</a>.
      </p>
      <h3>2024-06-25</h3>
      <p>
        Improved voice naming for LibVGM and MDX players. Now grouped by sound chip.
      </p>
      <p>══════════════════════════════════</p>
      <p>
        Contribute to <a href="https://www.github.com/mmontag/chip-player-js">Chip Player JS on Github</a>!
      </p>
    </div>
  );
}
