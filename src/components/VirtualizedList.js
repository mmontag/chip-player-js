import React, { useCallback, useEffect, useRef, useState } from 'react';
import ArrowKeyStepper from 'react-virtualized/dist/es/ArrowKeyStepper';
import List from 'react-virtualized/dist/es/List';
import WindowScroller from 'react-virtualized/dist/es/WindowScroller';
import 'react-virtualized/styles.css';
import { findDOMNode } from 'react-dom';
import { useHistory } from 'react-router-dom';
import TypeAheadManager from '../TypeAheadManager';

const rowHeightCache = {};

function getCurrentTheme() {
  return typeof document !== 'undefined' ? (document.documentElement.dataset.theme || 'msdos') : 'msdos';
}

export default VirtualizedList;

function VirtualizedList(props) {
  const {
    currContext,
    currIdx,
    loadingSongPath,
    onSongClick,
    itemList,
    songContext,
    rowRenderer,
    isSorted,
    scrollContainerRef,
    listRef,
    resetScrollOnListChange = false,
  } = props;

  const arrowKeyStepperRef = useRef();
  const history = useHistory();
  const [selectedRow, setSelectedRow] = useState(0);
  const [rowHeight, setRowHeight] = useState(() => {
    const theme = getCurrentTheme();
    return rowHeightCache[theme] ?? (theme === 'winamp' ? 17 : 19);
  });
  const updateHistoryRef = useRef();
  const selectedRowRef = useRef(selectedRow);
  const typeAheadRef = useRef();
  if (!typeAheadRef.current) {
    typeAheadRef.current = new TypeAheadManager({ onSelect: setSelectedRow });
  }

  useEffect(() => {
    return () => typeAheadRef.current.reset();
  }, [history.location.pathname, itemList]);

  /* --- Added by Antigravity */
  const prevPathnameRef = useRef(history.location.pathname);
  const prevItemListRef = useRef(itemList);
  const lastScrolledRowRef = useRef(null);

  let scrollToIndex = undefined;
  const pathnameChanged = history.location.pathname !== prevPathnameRef.current;

  if (pathnameChanged) {
    prevPathnameRef.current = history.location.pathname;
    prevItemListRef.current = itemList;
    lastScrolledRowRef.current = null;
  } else if (itemList !== prevItemListRef.current) {
    if (resetScrollOnListChange) {
      scrollToIndex = 0;
      lastScrolledRowRef.current = 0;
    }
    prevItemListRef.current = itemList;
  } else if (selectedRow !== lastScrolledRowRef.current) {
    scrollToIndex = selectedRow;
    lastScrolledRowRef.current = selectedRow;
  }
  /* --- */

  useEffect(() => {
    selectedRowRef.current = selectedRow;
  }, [selectedRow]);

  useEffect(() => {
    if (itemList.length > 0 && selectedRow >= itemList.length) {
      setSelectedRow(itemList.length - 1);
    }
  }, [itemList.length, selectedRow]);

  useEffect(() => {
    if (!scrollContainerRef.current) return;
    const theme = getCurrentTheme();
    if (rowHeightCache[theme] != null) {
      if (rowHeightCache[theme] !== rowHeight) {
        setRowHeight(rowHeightCache[theme]);
      }
      return;
    }
    const computed = getComputedStyle(scrollContainerRef.current).getPropertyValue('--rowHeight');
    const parsed = parseInt(computed, 10);
    if (!parsed) return;
    rowHeightCache[theme] = parsed;
    if (parsed !== rowHeight) {
      setRowHeight(parsed);
    }
  }, [scrollContainerRef, rowHeight]);

  // Create a new 'update history' function.
  useEffect(() => {
    updateHistoryRef.current = () => {
      if (!scrollContainerRef.current) return;
      const newState = {
        ...history.location.state,
        selectedRow: selectedRowRef.current,
        scrollTop: Math.round(scrollContainerRef.current.scrollTop),
      };
      // console.log('Updating history %s with new state:', history.location.pathname, newState);
      history.replace({
        // Double encode % because react-router will decode into history.
        pathname: history.location.pathname.replaceAll('%', '%25'),
        search: history.location.search,
      }, newState);
    };
  }, [scrollContainerRef, history]);

  useEffect(() => {
    // history.block runs *before* navigation.
    const unblock = history.block((location, action) => {
      if (!updateHistoryRef.current) return;
      // console.log(`History updating to location: ${location.pathname} with action: ${action}`);
      if (action === 'PUSH') {
        updateHistoryRef.current();
      }
    });
    return () => unblock();  // Cleanup on unmount
  }, [history, updateHistoryRef]);

  const onActivate = useCallback((index) => {
    // Song index may differ from item index if there are directories
    const item = itemList[index];
    if (!item) return () => {};
    const songIndex = item.idx ?? index;

    if (item.type === 'directory') {
      return (e) => {
        // console.log('Directory clicked', index, e);
        e.preventDefault();
        if (item.isBackLink) {
          history.goBack();
        } else {
          history.push(item.href, {
            prevPathname: window.location.pathname,
          });
        }
      }
    } else {
      return onSongClick(null, songContext, songIndex);
    }
  }, [history, itemList, songContext, onSongClick]);

  // Callback for ArrowKeyStepper.
  const selectCell = useCallback(({ scrollToRow }) => {
    setSelectedRow(scrollToRow);
  }, [setSelectedRow]);

  // Reset/restore selected row when itemList changes.
  useEffect(() => {
    const scrollTop = history.location.state?.scrollTop || 0;
    const row = history.location.state?.selectedRow || 0;
    setSelectedRow(row);
    // Ensure list is focused after a top-level (Browse, Favorites, etc) navigation.
    if (listRef.current) findDOMNode(listRef.current).focus({ preventScroll: true });
    // Skip redundant scrollTo(0, 0) when already at top.
    const container = scrollContainerRef.current;
    if (!container || (scrollTop === 0 && container.scrollTop === 0)) return;
    // TODO: pass scroll position and selected row from parent, along with itemList.
    // This can't be sync because 'setSelectedRow' is async.
    const timer = setTimeout(() => {
      scrollContainerRef.current?.scrollTo(0, scrollTop);
    }, 0);
    return () => clearTimeout(timer);
    // We only want to run this scroll-restoration effect when location pathname changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history.location.pathname]);

  if (scrollContainerRef.current == null) return null;

  return (
    <div onKeyDown={(e) => {
      // TODO: Possibly remove ArrowKeyStepper and just use this instead.
      if (e.target.tagName === 'INPUT') return;
      if (isSorted && typeAheadRef.current.handleKeyDown(e, itemList)) {
        return;
      }
      if (!e.repeat && (e.key === 'Enter' || e.key === 'Return')) {
        if (e.target.tagName === 'BUTTON') return;
        const index = selectedRow;
        listRef.current.scrollToRow(index);
        onActivate(index)(e);
      } else if (e.key === 'Backspace') {
        history.goBack();
      } else if (e.key === 'Home') {
        setSelectedRow(0);
      } else if (e.key === 'End') {
        setSelectedRow(itemList.length - 1);
      } else if (e.key === 'PageUp') {
        e.preventDefault();
        setSelectedRow(Math.max(0, selectedRow - 10));
      } else if (e.key === 'PageDown') {
        e.preventDefault();
        setSelectedRow(Math.min(itemList.length - 1, selectedRow + 10));
      }
    }}>
      <WindowScroller
        scrollElement={scrollContainerRef.current}
        onScroll={({ scrollTop }) => {
          listRef.current.scrollToPosition(scrollTop);
        }}
      >
        {({ height, registerChild, onChildScroll, scrollTop }) => (
          <>
            {props.children}
            <div ref={registerChild}>
              <ArrowKeyStepper
                ref={arrowKeyStepperRef}
                columnCount={1}
                rowCount={itemList.length}
                mode="cells"
                isControlled={true}
                scrollToRow={selectedRow}
                onScrollToChange={selectCell}
              >
                {({ onSectionRendered, scrollToRow }) => (
                  <List
                    ref={listRef}
                    onRowsRendered={({ startIndex, stopIndex }) => {
                      onSectionRendered({ rowStartIndex: startIndex, rowStopIndex: stopIndex })
                    }}
                    scrollToIndex={scrollToIndex}
                    scrollToAlignment="auto"
                    autoHeight
                    height={height || 0}
                    width={500}
                    onScroll={onChildScroll}
                    containerProps={{ autoFocus: true }}
                    containerStyle={{ width: "100%", maxWidth: "100%" }}
                    style={{ width: "100%" }}
                    rowCount={itemList.length}
                    rowHeight={rowHeight}
                    rowRenderer={({ index, key, style }) => {
                      const item = itemList[index];
                      // Song index may differ from item index if there are directories
                      // const songIndex = item.idx;
                      // const isPlaying = currContext === songContext && currIdx === songIndex;
                      const isPlaying = Boolean(item.path && currContext?.[currIdx]?.path === item.path);
                      const isLoading = Boolean(loadingSongPath && item.path && item.path === loadingSongPath);
                      const isSelected = index === scrollToRow;
                      const classNames = ['BrowseList-row'];
                      if (isPlaying) classNames.push('Song-now-playing');
                      if (isSelected) classNames.push('BrowseList-row-selected');
                      if (index % 2 === 0) classNames.push('even'); else classNames.push('odd');

                      // NOTE: Why not use ref.current.focus(), and rely on browser default behaviors?
                      // Focusing <a> element seems to force it to center of viewport.
                      // It is also impossible to play an item scrolled off screen if relying on <a> focus.
                      // For these reasons we will use a fake focus instead of the browser built-in.

                      const onSelect = (e) => {
                        typeAheadRef.current.reset();
                        setSelectedRow(index);
                        // Prevent focus on the anchor element
                        e.preventDefault();
                        // Bubble focus up to the containing List component (it should have a tabIndex)
                        let el = e.target.parentElement;
                        while (el?.tabIndex < 0) el = el.parentElement;
                        el?.focus({
                          preventScroll: true
                        });
                      };

                      const onActivateWithIndex = onActivate(index);

                      return <div key={key} style={style}
                                  className={classNames.join(' ')}
                                  onClick={onSelect}
                                  onDoubleClick={onActivateWithIndex}>{
                        rowRenderer({
                          item,
                          onPlay: onActivateWithIndex,
                          isLoading,
                        })
                      }</div>;
                    }}
                  />
                )}
              </ArrowKeyStepper>
            </div>
          </>
        )}
      </WindowScroller>
    </div>
  );
}
