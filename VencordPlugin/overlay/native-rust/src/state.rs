//! Overlay state machine, responsive layout breakpoints, and time-based animations.
//! Mirrors `VireoOverlay.cs` 1:1.

use std::time::Instant;

// Default size & corner radius match the floating panel's lyrics card (`.ls-card[data-part="lyrics"]`):
// width 420px, height ~172px (2-line active / bilingual card), border-radius 18px.
pub const DEFAULT_WIDTH_DIP: f64 = 420.0;
pub const DEFAULT_HEIGHT_DIP: f64 = 172.0;
pub const CORNER_RADIUS_DIP: f32 = 18.0;
pub const MIN_WIDTH_DIP: f64 = 220.0;
pub const MIN_HEIGHT_DIP: f64 = 68.0;
pub const MAX_WIDTH_DIP: f64 = 1280.0;
pub const MAX_HEIGHT_DIP: f64 = 640.0;

pub const CLOSE_BTN_SIZE_DIP: f32 = 22.0;
pub const CLOSE_BTN_MARGIN_DIP: f32 = 10.0;

pub const LYRIC_ANIM_DURATION_MS: f32 = 220.0;
pub const CLOSE_FADE_IN_MS: f32 = 140.0;
pub const CLOSE_FADE_OUT_MS: f32 = 180.0;
pub const CLOSE_TARGET_OPACITY: f32 = 0.9;

#[derive(Debug, Clone)]
pub struct IncomingLyric {
    pub prev: String,
    pub active: String,
    pub trans: String,
    pub next: String,
    pub paused: bool,
    pub muted: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct LayoutMetrics {
    pub active_font_size: f32,
    pub active_line_height: f32,
    pub sub_font_size: f32,
    pub trans_font_size: f32,
    pub trans_line_height: f32,
    pub margin_left: f32,
    pub margin_top: f32,
    pub margin_right: f32,
    pub margin_bottom: f32,
    pub show_prev: bool,
    pub show_trans: bool,
    pub show_next: bool,
}

#[derive(Debug, Clone, Copy)]
struct FadeAnim {
    start_val: f32,
    target_val: f32,
    duration_ms: f32,
    start_time: Instant,
}

impl FadeAnim {
    fn sample(&self, now: Instant) -> (f32, bool) {
        let elapsed_ms = now.saturating_duration_since(self.start_time).as_secs_f32() * 1000.0;
        if self.duration_ms <= 0.0 || elapsed_ms >= self.duration_ms {
            (self.target_val, true)
        } else {
            let t = (elapsed_ms / self.duration_ms).clamp(0.0, 1.0);
            let val = self.start_val + (self.target_val - self.start_val) * t;
            (val, false)
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct LyricAnim {
    start_time: Instant,
    animate_trans: bool,
}

pub struct OverlayState {
    pub prev_text: String,
    pub active_text: String,
    pub trans_text: String,
    pub next_text: String,
    pub has_prev_value: bool,
    pub has_next_value: bool,
    pub paused: bool,
    pub muted: bool,
    last_active: Option<String>,

    // Animation state
    lyric_anim: Option<LyricAnim>,
    pub active_translate_y: f32,
    pub active_opacity: f32,
    pub trans_translate_y: f32,
    pub trans_opacity: f32,

    // Close button hover fade
    close_anim: Option<FadeAnim>,
    pub close_opacity: f32,
    pub is_hovered: bool,
}

impl OverlayState {
    pub fn new(preview_mode: bool) -> Self {
        let mut state = Self {
            prev_text: "...".to_string(),
            active_text: "Preparing lyrics...".to_string(),
            trans_text: String::new(),
            next_text: "...".to_string(),
            has_prev_value: false,
            has_next_value: false,
            paused: false,
            muted: true,
            last_active: None,
            lyric_anim: None,
            active_translate_y: 0.0,
            active_opacity: 1.0,
            trans_translate_y: 0.0,
            trans_opacity: 1.0,
            close_anim: None,
            close_opacity: 0.0,
            is_hovered: false,
        };

        if preview_mode {
            state.apply_lyric(
                IncomingLyric {
                    prev: "But her boyfriend's like her dad, just like a dad".to_string(),
                    active: "And all those flames that burned before him".to_string(),
                    trans: String::new(),
                    next: "Now he's gotta firefight, got cool the bad".to_string(),
                    paused: false,
                    muted: false,
                },
                false,
                DEFAULT_HEIGHT_DIP as f32,
                Instant::now(),
            );
        }

        state
    }

    pub fn apply_lyric(
        &mut self,
        incoming: IncomingLyric,
        animate: bool,
        current_height_dip: f32,
        now: Instant,
    ) {
        let active = if incoming.active.is_empty() {
            "Play a song to display lyrics".to_string()
        } else {
            incoming.active
        };

        let active_changed = self.last_active.as_deref() != Some(active.as_str());
        let had_prev = self.last_active.is_some();
        self.last_active = Some(active.clone());

        self.muted = incoming.muted;
        self.paused = incoming.paused;
        self.has_prev_value = !incoming.prev.is_empty();
        self.has_next_value = !incoming.next.is_empty();

        self.prev_text = if self.has_prev_value {
            incoming.prev
        } else {
            "...".to_string()
        };
        self.active_text = active;
        self.trans_text = incoming.trans;
        self.next_text = if self.has_next_value {
            incoming.next
        } else {
            "...".to_string()
        };

        if animate && had_prev && active_changed {
            let show_trans = current_height_dip > 84.0 && !self.trans_text.is_empty();
            self.lyric_anim = Some(LyricAnim {
                start_time: now,
                animate_trans: show_trans,
            });
            self.active_translate_y = 5.0;
            self.active_opacity = 0.28;
            if show_trans {
                self.trans_translate_y = 4.0;
                self.trans_opacity = 0.20;
            } else {
                self.trans_translate_y = 0.0;
                self.trans_opacity = 1.0;
            }
        }
    }

    pub fn set_hovered(&mut self, hovered: bool, now: Instant) -> bool {
        if self.is_hovered == hovered {
            return false;
        }
        self.is_hovered = hovered;
        let (target, duration_ms) = if hovered {
            (CLOSE_TARGET_OPACITY, CLOSE_FADE_IN_MS)
        } else {
            (0.0, CLOSE_FADE_OUT_MS)
        };
        self.close_anim = Some(FadeAnim {
            start_val: self.close_opacity,
            target_val: target,
            duration_ms,
            start_time: now,
        });
        true
    }

    pub fn is_animating(&self) -> bool {
        self.lyric_anim.is_some() || self.close_anim.is_some()
    }

    /// Advances active animations to `now`. Returns `true` if visual state changed.
    pub fn tick(&mut self, now: Instant) -> bool {
        let mut changed = false;

        if let Some(anim) = self.lyric_anim {
            changed = true;
            let elapsed_ms = now.saturating_duration_since(anim.start_time).as_secs_f32() * 1000.0;
            if elapsed_ms >= LYRIC_ANIM_DURATION_MS {
                self.active_translate_y = 0.0;
                self.active_opacity = 1.0;
                self.trans_translate_y = 0.0;
                self.trans_opacity = 1.0;
                self.lyric_anim = None;
            } else {
                let t = (elapsed_ms / LYRIC_ANIM_DURATION_MS).clamp(0.0, 1.0);
                // WPF CubicEase (EaseOut): 1 - (1 - t)^3
                let inv = 1.0 - t;
                let eased = 1.0 - inv * inv * inv;
                self.active_translate_y = 5.0 * (1.0 - eased);
                self.active_opacity = 0.28 + (1.0 - 0.28) * eased;
                if anim.animate_trans {
                    self.trans_translate_y = 4.0 * (1.0 - eased);
                    self.trans_opacity = 0.20 + (1.0 - 0.20) * eased;
                } else {
                    self.trans_translate_y = 0.0;
                    self.trans_opacity = 1.0;
                }
            }
        }

        if let Some(anim) = self.close_anim {
            changed = true;
            let (val, done) = anim.sample(now);
            self.close_opacity = val;
            if done {
                self.close_anim = None;
            }
        }

        changed
    }

    pub fn stack_opacity(&self) -> f32 {
        if self.paused {
            0.78
        } else {
            1.0
        }
    }

    pub fn compute_layout(&self, width_dip: f32, height_dip: f32) -> LayoutMetrics {
        let w = width_dip.max(1.0);
        let h = height_dip.max(1.0);

        let active_font_size = (w * 0.043).min(h * 0.12).clamp(14.0, 26.0);
        let sub_font_size = (w * 0.0286).min(h * 0.082).clamp(11.0, 15.0);
        let trans_font_size = (w * 0.0275).min(h * 0.085).clamp(11.0, 16.0);

        let active_line_height = (active_font_size * 1.45).round();
        let trans_line_height = (trans_font_size * 1.4).round();

        let has_trans = !self.trans_text.is_empty();

        if h <= 84.0 {
            LayoutMetrics {
                active_font_size,
                active_line_height,
                sub_font_size,
                trans_font_size,
                trans_line_height,
                margin_left: 18.0,
                margin_top: 4.0,
                margin_right: 18.0,
                margin_bottom: 4.0,
                show_prev: false,
                show_trans: false,
                show_next: false,
            }
        } else if h <= 118.0 {
            LayoutMetrics {
                active_font_size,
                active_line_height,
                sub_font_size,
                trans_font_size,
                trans_line_height,
                margin_left: 20.0,
                margin_top: 8.0,
                margin_right: 20.0,
                margin_bottom: 8.0,
                show_prev: false,
                show_trans: has_trans,
                show_next: !has_trans && self.has_next_value,
            }
        } else {
            LayoutMetrics {
                active_font_size,
                active_line_height,
                sub_font_size,
                trans_font_size,
                trans_line_height,
                margin_left: 28.0,
                margin_top: 20.0,
                margin_right: 28.0,
                margin_bottom: 20.0,
                show_prev: self.has_prev_value || !self.muted,
                show_trans: has_trans,
                show_next: self.has_next_value || !self.muted,
            }
        }
    }
}
