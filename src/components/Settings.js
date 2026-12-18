import React, { memo, useCallback, useContext } from 'react';
import PlayerParams from './PlayerParams';
import Spinner from './Spinner';
import { UserContext } from "./UserProvider";
import { BRIR_MODELS, DEFAULT_HEADPHONE_MIX, DEFAULT_HEADPHONE_MODE } from '../config';

const themes = [
  {
    value: 'msdos',
    label: 'MS-DOS',
  },
  {
    value: 'winamp',
    label: 'Winamp',
  }
];

const silenceOptions = [
  { value: -1, label: 'None' },
  { value: 0, label: '0 seconds (Gapless)' },
  { value: 1, label: '1 second' },
  { value: 2, label: '2 seconds' },
  { value: 3, label: '3 seconds' },
  { value: 5, label: '5 seconds' },
];

function Settings(props) {
  const {
    ejected,
    tempo,
    voiceMask,
    voiceGroups,
    onVoiceMaskChange,
    onTempoChange,
    paramDefs,
    paramValues,
    onParamChange,
    onPinParam,
    persistedSettings,
    sequencer,
    headphoneLoading,
  } = props;

  const { settings, updateSettings } = useContext(UserContext);
  const theme = settings?.theme;
  const silenceDuration = settings?.silenceDuration ?? -1;
  const headphoneMode = settings?.headphoneMode ?? DEFAULT_HEADPHONE_MODE;
  const headphoneMix = settings?.headphoneMix ?? DEFAULT_HEADPHONE_MIX;

  const handleThemeChange = useCallback((e) => {
    updateSettings({ theme: e.target.value });
  }, [updateSettings]);

  const handleSilenceDurationChange = useCallback((e) => {
    updateSettings({ silenceDuration: Number(e.target.value) });
  }, [updateSettings]);

  const handleHeadphoneModeChange = useCallback((e) => {
    updateSettings({ headphoneMode: e.target.value });
  }, [updateSettings]);

  const handleHeadphoneMixChange = useCallback((e) => {
    updateSettings({ headphoneMix: parseFloat(e.target.value) });
  }, [updateSettings]);

  const handleResetHeadphoneMix = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    updateSettings({ headphoneMix: DEFAULT_HEADPHONE_MIX });
  }, [updateSettings]);

  return (
    <div className='Settings'>
      <h3>{sequencer?.getPlayer()?.name || 'Player'} Settings</h3>
      {sequencer?.getPlayer() ?
        <PlayerParams
          ejected={ejected}
          tempo={tempo}
          voiceMask={voiceMask}
          voiceGroups={voiceGroups}
          onTempoChange={onTempoChange}
          onVoiceMaskChange={onVoiceMaskChange}
          paramDefs={paramDefs}
          paramValues={paramValues}
          onParamChange={onParamChange}
          onPinParam={onPinParam}
          persistedSettings={persistedSettings}
          playerKey={sequencer?.getPlayer()?.playerKey}
        />
        :
        <div>(No active player)</div>}
      <h3>Global Settings</h3>
      <span className='PlayerParams-param'>
        <label htmlFor='theme' className="PlayerParams-label-wide">
          Theme:{' '}
        </label>
        <select
          id='theme'
          onChange={handleThemeChange}
          value={theme}>
          {themes.map(option =>
            <option key={option.value} value={option.value}>{option.label}</option>
          )}
        </select>
      </span>
      <span className='PlayerParams-param'>
        <label htmlFor='silenceDuration' title='Silence between songs' className="PlayerParams-label-wide">
          Insert Silence:{' '}
        </label>
        <select
          id='silenceDuration'
          onChange={handleSilenceDurationChange}
          value={silenceDuration}>
          {silenceOptions.map(option =>
            <option key={option.value} value={option.value}>{option.label}</option>
          )}
        </select>
      </span>
      <span className='PlayerParams-param'>
        <label
          htmlFor='headphoneMode'
          title='Binaural room simulation (BRIR) for natural speaker-like stereo imaging on headphones'
          className="PlayerParams-label-wide">
          Headphone Mode:{' '}
        </label>
        <select
          id='headphoneMode'
          onChange={handleHeadphoneModeChange}
          value={headphoneMode}>
          {BRIR_MODELS.map(option =>
            <option key={option.value} value={option.value}>{option.label}</option>
          )}
        </select>
        {headphoneLoading && <Spinner />}
      </span>
      {headphoneMode !== DEFAULT_HEADPHONE_MODE && (
        <span className='PlayerParams-param'>
          <label
            htmlFor='headphoneMix'
            title='Wet/Dry balance for Headphone Mode (double-click or right-click to reset to 100%)'
            className="PlayerParams-label-wide">
            Headphone Mix:{' '}
          </label>
          <input
            id='headphoneMix'
            type='range'
            min={0}
            max={1}
            step={0.05}
            onChange={handleHeadphoneMixChange}
            onDoubleClick={handleResetHeadphoneMix}
            onContextMenu={handleResetHeadphoneMix}
            value={headphoneMix}
          />
          {' '}
          {Math.round(headphoneMix * 100)}%
        </span>
      )}
    </div>
  );
}

export default memo(Settings);
