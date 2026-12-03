import React, { memo, useCallback, useContext } from 'react';
import FavoriteButton from './FavoriteButton';
import Spinner from './Spinner';
import { UserContext } from './UserProvider';
import VirtualizedList from './VirtualizedList';
import bytes from 'bytes';

const FavoriteRow = (props) => {
  const {
    item, onPlay, isLoading
  } = props;
  const { href, path, mtime, size } = item;
  const date = mtime ? new Date(mtime * 1000).toISOString().split('T')[0] : '';
  const name = path.split('/').pop();

  return (
    <>
      <div className="BrowseList-colName">
        <FavoriteButton item={item}/>
        <a onClick={onPlay} href={href}>{name}</a>
        {isLoading && <Spinner className="BrowseList-spinner"/>}
      </div>
      <div className="BrowseList-colMtime">
        {date}
      </div>
      <div className="BrowseList-colSize">
        {size != null && bytes(size, { unitSeparator: ' ' })}
      </div>
    </>
  )
};

export default memo(Favorites);

function Favorites(props) {
  const {
    scrollContainerRef,
    currContext,
    currIdx,
    loadingSongPath,
    onSongClick,
    handleShufflePlay,
    listRef,
  } = props;

  const {
    user,
    loadingUser,
    faves,
    favesContext,
    handleLogin,
  } = useContext(UserContext);

  const handleShufflePlayFavorites = useCallback(() => {
    handleShufflePlay('favorites');
  }, [handleShufflePlay]);

  if (loadingUser && faves.length === 0) {
    return <p>Loading user data...</p>;
  }

  if (!scrollContainerRef.current) {
    return <p>Loading...</p>;
  }

  if (!user && faves.length === 0) {
    return (
      <span>
        You must <a href="#" onClick={handleLogin}>
        login or signup</a> to save favorites.
      </span>
    );
  }

  return (
    <VirtualizedList
      {...{
        scrollContainerRef,
        currContext,
        currIdx,
        loadingSongPath,
        onSongClick,
        listRef,
        itemList: faves,
        songContext: favesContext,
        rowRenderer: FavoriteRow,
      }}
    >
      <h3 className="Browse-topRow">
        Favorite Songs ({faves.length})
        {faves.length > 1 &&
          <button
            className="box-button"
            title={`Shuffle all ${faves.length} favorites`}
            onClick={handleShufflePlayFavorites}>
            Shuffle Play
          </button>}
      </h3>
      {faves.length === 0 &&
        <div style={{ padding: '0 1em' }}>
          You don't have any favorites yet.<br/>
          Click the &#003; heart icon next to any song to save a favorite.
        </div>}
    </VirtualizedList>
  );
}
