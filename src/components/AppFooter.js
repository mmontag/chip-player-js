import React, { memo, useCallback, useContext } from 'react';
import TimeSlider from './TimeSlider';
import VolumeSlider from './VolumeSlider';
import FavoriteButton from './FavoriteButton';
import { REPEAT_LABELS, SHUFFLE_LABELS } from '../Sequencer';
import { UserContext } from './UserProvider';
import DirectoryLink from './DirectoryLink';
import Spinner from './Spinner';
import { pathJoin } from '../util';

function directoryLinkFromFilepath(filepath) {
  if (!filepath) return null;
  const sep = '/';

  filepath = filepath
    .split(sep).slice(0, -1).join(sep);
  return <DirectoryLink dim to={pathJoin('/browse', encodeURI(filepath))}>{filepath}</DirectoryLink>;
}

export default memo(AppFooter);
function AppFooter(props) {
  const {
    // this.state.
    currentSongDurationMs,
    currentSongNumSubtunes,
    currentSongSubtune,
    ejected,
    songLoading,
    showLoading,
    loadingSongPath,
    imageUrl,
    infoTexts,
    md5,
    paused,
    repeat,
    shuffle,
    songId,
    songPath,
    songUrl,
    subtitle,
    title,
    volume,

    // this.
    getCurrentSongLink,
    handleCopyLink,
    handleCycleRepeat,
    handleCycleShuffle,
    handleTimeSliderChange,
    handleTimeSliderDrag,
    handleVolumeChange,
    sequencer,
    toggleInfo,
    togglePause,
  } = props;

  const {
    faves,
  } = useContext(UserContext);

  const activePath = showLoading ? loadingSongPath : songPath;
  const directoryLink = directoryLinkFromFilepath(activePath);
  const loadingTitle = loadingSongPath ? loadingSongPath.split('/').pop() : '';
  const subtuneText = `Tune ${currentSongSubtune + 1} of ${currentSongNumSubtunes}`;
  const isTracker = Boolean(songPath && /\.(mod|xm|s3m|it)$/i.test(songPath));
  const transportDisabled = ejected && !songLoading;
  const playPauseDisabled = ejected || songLoading;

  const handleToggleInfo = useCallback((e) => {
    e.preventDefault();
    toggleInfo();
  }, [toggleInfo]);

  const handleCopySongLink = useCallback((e) => {
    e.preventDefault();
    handleCopyLink(getCurrentSongLink());
  }, [getCurrentSongLink, handleCopyLink]);

  const handleCopySubtuneLink = useCallback((e) => {
    e.preventDefault();
    handleCopyLink(getCurrentSongLink(/*withSubtune=*/true));
  }, [getCurrentSongLink, handleCopyLink]);

  const playPauseTitle = paused ? 'Play' : 'Pause';
  const playPauseClass = paused ? 'icon-play' : 'icon-pause';

  return (
    <div className="AppFooter">
      <div className="AppFooter-main">
        <div className="AppFooter-top-row">
          <button onClick={() => sequencer.prevSong()}
                  title="Previous"
                  className="box-button"
                  disabled={transportDisabled}>
            <span className="inline-icon icon-prev"/>
          </button>
          <button onClick={togglePause}
                  title={playPauseTitle}
                  className="box-button"
                  disabled={playPauseDisabled}>
            <span className={`inline-icon ${playPauseClass}`}/>
          </button>
          <button onClick={() => sequencer.nextSong()}
                  title="Next"
                  className="box-button"
                  disabled={transportDisabled}>
            <span className="inline-icon icon-next"/>
          </button>
          {!showLoading && currentSongNumSubtunes > 1 &&
            <>
              {songPath ?
                <a style={{ color: 'var(--neutral4)' }}
                   href={getCurrentSongLink(/*subtune=*/true)}
                   title="Copy subtune link to clipboard"
                   onClick={handleCopySubtuneLink}>
                  {subtuneText}
                  <span className="inline-icon icon-copy"/>
                </a>
                :
                subtuneText
              }
              <button
                className="AppFooter-back box-button"
                disabled={ejected}
                onClick={() => sequencer.prevSubtune()}>
                <span className="inline-icon icon-back"/>
              </button>
              <button
                className="AppFooter-forward box-button"
                disabled={ejected}
                onClick={() => sequencer.nextSubtune()}>
                <span className="inline-icon icon-forward"/>
              </button>
            </>}
          <button title="Cycle Repeat (repeat off, repeat all songs in the context, or repeat one song)"
                  style={{ marginLeft: 'auto' }}
                  className="AppFooter-repeat box-button" onClick={handleCycleRepeat}>
            <span className="inline-icon icon-repeat"/>
            {REPEAT_LABELS[repeat]}
          </button>
          <button title="Toggle shuffle mode"
                  className="AppFooter-shuffle box-button" onClick={handleCycleShuffle}>
            <span className="inline-icon icon-shuffle"/>
            {SHUFFLE_LABELS[shuffle]}
          </button>
        </div>
        <div style={{ display: 'flex', gap: 'var(--charW2)' }}>
          <TimeSlider
            paused={paused}
            songPath={songPath}
            showLoading={showLoading}
            currentSongDurationMs={showLoading ? 0 : currentSongDurationMs}
            getCurrentPositionMs={() => {
              // TODO: reevaluate this approach
              if (sequencer && sequencer.getPlayer()) {
                return sequencer.getPlayer().getPositionMs();
              }
              return 0;
            }}
            onDrag={handleTimeSliderDrag}
            onChange={handleTimeSliderChange}/>
          <VolumeSlider
            onChange={(e) => {
              handleVolumeChange(e.target.value);
            }}
            handleReset={(e) => {
              handleVolumeChange(100);
              e.preventDefault();
              e.stopPropagation();
            }}
            title="Double-click or right-click to reset to 100%."
            value={volume}/>
        </div>
        {(!ejected || showLoading) &&
          <div className="SongDetails">
            {faves && activePath &&
              <FavoriteButton item={{
                path: activePath,
                songId: showLoading ? null : songId,
                href: showLoading ? null : songUrl,
              }}/>}
            <div className="SongDetails-title">
              {showLoading ?
                loadingTitle
                :
                <>
                  {songPath ?
                    <>
                      <a href={getCurrentSongLink()}
                         title="Copy song link to clipboard"
                         onClick={handleCopySongLink}>
                        {title}{' '}
                        <span className="inline-icon icon-copy"/>
                      </a>
                      {songUrl &&
                        <a href={songUrl}
                           title="Download song">
                          <span className="inline-icon icon-download"/>
                        </a>
                      }
                    </>
                    :
                    title
                  }
                  {infoTexts.length > 0 &&
                    <a onClick={handleToggleInfo} href="#" title="Display song information">
                      тхт
                    </a>
                  }
                  {md5 && isTracker &&
                    <a href={`https://modsamplemaster.thegang.nu/module.php?md5=${md5}`}
                       title="Look up this song on Mod Sample Master" target="_blank">
                      msm
                    </a>
                  }
                </>
              }
            </div>
            <div className="SongDetails-subtitle">
              {showLoading ?
                <span className="SongDetails-loading" role="status" aria-live="polite">
                  Loading...<Spinner/>
                </span>
                :
                subtitle
              }
            </div>
            <div className="SongDetails-filepath">{directoryLink}</div>
          </div>}
      </div>
      {!showLoading && imageUrl && <img alt="Cover art" className="AppFooter-art" src={imageUrl}/>}
    </div>
  );
}
