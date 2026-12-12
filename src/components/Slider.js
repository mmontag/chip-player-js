import React, {PureComponent} from 'react';
import autoBindReact from 'auto-bind/react';

export default class Slider extends PureComponent {
  constructor(props) {
    super(props);
    autoBindReact(this);

    this.node = React.createRef();
    this.knob = React.createRef();
    this.activePointerId = null;
    this.dragBounds = null;
    this.draggedPos = 0;
    this.snapbackTimer = null;
    this.state = {
      dragging: false,
      draggedPos: null,
    };
  }

  componentWillUnmount() {
    this.removeWindowListeners();
    clearTimeout(this.snapbackTimer);
  }

  addWindowListeners() {
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerCancel);
  }

  removeWindowListeners() {
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerCancel);
  }

  getPosFromClientX(clientX) {
    const { left, width, knobHalfWidth } = this.dragBounds;
    if (!width) return 0;
    const frac = (clientX - left - knobHalfWidth) / width;
    return Math.max(Math.min(frac, 1), 0);
  }

  onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    clearTimeout(this.snapbackTimer);

    const nodeRect = this.node.current.getBoundingClientRect();
    const knobRect = this.knob.current.getBoundingClientRect();
    this.dragBounds = {
      left: nodeRect.left,
      width: nodeRect.width,
      knobHalfWidth: knobRect.width / 2,
    };
    this.activePointerId = event.pointerId;
    this.addWindowListeners();

    const pos = this.getPosFromClientX(event.clientX);
    this.draggedPos = pos;
    this.setState({ dragging: true, draggedPos: pos });
    this.props.onDrag(pos);
  }

  onPointerMove(event) {
    if (this.activePointerId !== event.pointerId || !this.dragBounds) return;
    const pos = this.getPosFromClientX(event.clientX);
    this.draggedPos = pos;
    this.setState({ draggedPos: pos });
    this.props.onDrag(pos);
  }

  finishDrag(event, shouldCommit) {
    if (this.activePointerId !== event.pointerId) return;
    this.activePointerId = null;
    this.dragBounds = null;
    this.removeWindowListeners();
    const finalPos = this.draggedPos;

    // Wait a moment to prevent 'snapback' (pos momentarily won't match draggedPos)
    clearTimeout(this.snapbackTimer);
    this.snapbackTimer = setTimeout(() => {
      this.setState({ dragging: false });
    }, 150);

    if (shouldCommit) {
      this.props.onChange(finalPos);
    } else {
      this.props.onDrag(null);
    }
  }

  onPointerUp(event) {
    this.finishDrag(event, true);
  }

  onPointerCancel(event) {
    this.finishDrag(event, false);
  }

  render() {
    const pos = Math.max(Math.min((this.state.dragging ? this.state.draggedPos : this.props.pos), 1), 0) * 100 + '%';
    return (
      <div ref={this.node}
           className="Slider"
           onPointerDown={this.onPointerDown}>
        <div className="Slider-rail"/>
        <div className="Slider-knob"
             ref={this.knob}
             style={{left: pos}}/>
      </div>
    );
  }
}
