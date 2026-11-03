"""Stateful, anonymous entry counting from two virtual gates."""

from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np

Point = Tuple[int, int]
Line = Tuple[Point, Point]


@dataclass
class _TrackState:
    previous: Point
    last_seen: int = 0
    entered: bool = False
    counted: bool = False


@dataclass
class DirectionalEntryCounter:
    """Count once after a track crosses entry then confirmation in the same direction.

    With image coordinates, ``from_side=1`` means a person approaches a horizontal
    gate from below and crosses upward. ROI checks use the bottom-center of each
    detection, which is a steadier proxy for foot position than the box center.
    """

    entry_line: Line
    confirmation_line: Line
    roi: Optional[Sequence[Point]] = None
    from_side: int = 1
    forget_after_frames: int = 300
    states: Dict[int, _TrackState] = field(default_factory=dict)
    frame_index: int = 0

    def __post_init__(self) -> None:
        if self.from_side not in (-1, 1):
            raise ValueError("from_side must be either -1 or 1")
        if self.roi is not None and len(self.roi) < 3:
            raise ValueError("roi must contain at least three points")

    @staticmethod
    def _side(line: Line, point: Point) -> int:
        (x1, y1), (x2, y2) = line
        cross = (x2 - x1) * (point[1] - y1) - (y2 - y1) * (point[0] - x1)
        return 1 if cross > 0 else (-1 if cross < 0 else 0)

    @staticmethod
    def _within_segment(line: Line, point: Point, previous: Point) -> bool:
        """Reject crossings of the infinite extension beyond either gate endpoint."""
        (x1, y1), (x2, y2) = line
        dx, dy = x2 - x1, y2 - y1
        length_squared = dx * dx + dy * dy
        if length_squared == 0:
            return False
        # Project the midpoint of the trajectory onto the finite gate segment.
        mx, my = (point[0] + previous[0]) / 2, (point[1] + previous[1]) / 2
        projection = ((mx - x1) * dx + (my - y1) * dy) / length_squared
        return 0 <= projection <= 1

    def _crossed_forward(self, line: Line, previous: Point, current: Point) -> bool:
        before = self._side(line, previous)
        after = self._side(line, current)
        return (
            before in (self.from_side, 0)
            and after == -self.from_side
            and self._within_segment(line, current, previous)
        )

    def _crossed_backward(self, line: Line, previous: Point, current: Point) -> bool:
        before = self._side(line, previous)
        after = self._side(line, current)
        return (
            before in (-self.from_side, 0)
            and after == self.from_side
            and self._within_segment(line, current, previous)
        )

    def _inside_roi(self, point: Point) -> bool:
        if self.roi is None:
            return True
        polygon = np.array(self.roi, dtype="int32")
        return cv2.pointPolygonTest(polygon, point, False) >= 0

    def advance_frame(self) -> None:
        self.frame_index += 1
        expired = [
            track_id
            for track_id, state in self.states.items()
            if self.frame_index - state.last_seen > self.forget_after_frames
        ]
        for track_id in expired:
            del self.states[track_id]

    def update(self, track_id: int, foot_point: Point) -> bool:
        """Update one tracked person and return True only for a confirmed entry."""
        state = self.states.get(track_id)
        if state is None:
            self.states[track_id] = _TrackState(previous=foot_point, last_seen=self.frame_index)
            return False

        previous = state.previous
        state.previous = foot_point
        state.last_seen = self.frame_index
        if state.counted:
            return False

        if state.entered:
            # Returning through the initial gate before confirmation cancels the attempt.
            if self._crossed_backward(self.entry_line, previous, foot_point):
                state.entered = False
            elif self._crossed_forward(self.confirmation_line, previous, foot_point):
                state.counted = True
                return True
        elif self._inside_roi(foot_point) and self._crossed_forward(self.entry_line, previous, foot_point):
            state.entered = True

        return False
