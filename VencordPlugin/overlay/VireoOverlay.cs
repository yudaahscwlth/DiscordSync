using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;

namespace VireoOverlay
{
    public class OverlayState
    {
        public string prev { get; set; }
        public string active { get; set; }
        public string trans { get; set; }
        public string next { get; set; }
        public bool paused { get; set; }
        public bool muted { get; set; }
    }

    public class SavedBounds
    {
        public double Left { get; set; }
        public double Top { get; set; }
        public double Width { get; set; }
        public double Height { get; set; }
    }

    [Flags]
    internal enum ResizeEdge
    {
        None = 0,
        Left = 1,
        Right = 2,
        Top = 4,
        Bottom = 8
    }

    public class LyricsOverlayWindow : Window
    {
        // Windows 11 Always-On Pure Gaussian Blur (ACCENT_ENABLE_BLURBEHIND):
        // The ONLY Windows 11 DWM backdrop that:
        // - Stays transparently blurred 100% of the time even when unfocused (unlike DWMSBT_TRANSIENTWINDOW)
        // - Has ZERO 85% white/black luminosity clamp (unlike Win11 24H2/25H2 ACCENT_ENABLE_ACRYLICBLURBEHIND)
        // - Drags & resizes smoothly at 60fps with zero blinking
        private const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        private const int DWMWA_BORDER_COLOR = 34;

        private const int DWMWCP_ROUND = 2;
        private const uint DWMWA_COLOR_NONE = 0xFFFFFFFE;

        private const int WCA_ACCENT_POLICY = 19;
        private const int ACCENT_ENABLE_BLURBEHIND = 3;

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int dwAttribute, ref int pvAttribute, int cbAttribute);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int dwAttribute, ref uint pvAttribute, int cbAttribute);

        [StructLayout(LayoutKind.Sequential)]
        private struct AccentPolicy
        {
            public int AccentState;
            public uint AccentFlags;
            public uint GradientColor;
            public uint AnimationId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct WindowCompositionAttributeData
        {
            public int Attribute;
            public IntPtr Data;
            public int SizeOfData;
        }

        [DllImport("user32.dll")]
        private static extern int SetWindowCompositionAttribute(IntPtr hwnd, ref WindowCompositionAttributeData data);

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [DllImport("user32.dll")]
        private static extern bool GetCursorPos(out POINT lpPoint);

        private IntPtr _hwnd = IntPtr.Zero;

        private readonly TextBlock _prevText;
        private readonly TextBlock _activeText;
        private readonly Border _transWrap;
        private readonly TextBlock _transText;
        private readonly TextBlock _nextText;
        private readonly StackPanel _lyricsStack;
        private readonly Button _closeBtn;
        private readonly TranslateTransform _activeTransform;
        private readonly TranslateTransform _transTransform;

        private string _lastActive = null;
        private bool _hasPrevValue = false;
        private bool _hasNextValue = false;
        private bool _isMuted = true;
        private readonly string _boundsPath;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();

        // 4-way + 4-corner smooth resize state
        private ResizeEdge _activeResizeEdge = ResizeEdge.None;
        private Point _resizeStartScreenDip;
        private Rect _resizeStartBounds;

        public LyricsOverlayWindow(bool previewMode)
        {
            string appDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "VireoOverlay"
            );
            Directory.CreateDirectory(appDir);
            _boundsPath = Path.Combine(appDir, "bounds.json");

            Title = "Vireo Lyrics";
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            ResizeMode = ResizeMode.NoResize; // handled cleanly via 8 custom invisible edge/corner handles
            Topmost = true;
            ShowInTaskbar = false;
            Background = Brushes.Transparent;
            MinWidth = 220;
            MinHeight = 68;
            MaxWidth = 1280;
            MaxHeight = 640;

            LoadSavedBounds();

            // Bundled official Google Fonts Inter (400/500/700/800) for exact 1:1 typography
            FontFamily fontStack = LoadInterFontFamily();

            // Luminous frosted glass fill tuned to offset DWM BLURBEHIND's slight dimming
            // so luminance closely matches the floating panel card on both bright & dark backgrounds
            var glassSurface = new Border
            {
                Background = new LinearGradientBrush(
                    Color.FromArgb(0x2A, 0xFF, 0xFF, 0xFF), // ~16.5% bright glass sheen at top
                    Color.FromArgb(0x1C, 0xFF, 0xFF, 0xFF), // ~11% crisp glass veil at bottom
                    new Point(0.5, 0),
                    new Point(0.5, 1)
                ),
                BorderBrush = new LinearGradientBrush(
                    Color.FromArgb(0x6B, 0xFF, 0xFF, 0xFF), // rgba(255,255,255,0.42) top specular highlight
                    Color.FromArgb(0x3D, 0xFF, 0xFF, 0xFF), // rgba(255,255,255,0.24) side/bottom glass rim
                    new Point(0.5, 0),
                    new Point(0.5, 1)
                ),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8), // exact pixel match to Win11 DWMWCP_ROUND (zero protruding corners)
                SnapsToDevicePixels = true
            };

            var rootGrid = new Grid();
            glassSurface.Child = rootGrid;

            // Subtle inner top specular reflection (matches inset 0 1px 0 rgba(255,255,255,0.28))
            var topHighlight = new Border
            {
                Height = 1,
                VerticalAlignment = VerticalAlignment.Top,
                Margin = new Thickness(12, 0, 12, 0),
                Background = new LinearGradientBrush(
                    Color.FromArgb(0x00, 0xFF, 0xFF, 0xFF),
                    Color.FromArgb(0x00, 0xFF, 0xFF, 0xFF),
                    new Point(0, 0.5),
                    new Point(1, 0.5)
                ),
                IsHitTestVisible = false
            };
            ((LinearGradientBrush)topHighlight.Background).GradientStops.Add(
                new GradientStop(Color.FromArgb(0x47, 0xFF, 0xFF, 0xFF), 0.5)
            );
            rootGrid.Children.Add(topHighlight);

            // Centered 3-line lyrics stack (1:1 with floating panel .lyrics-view)
            _lyricsStack = new StackPanel
            {
                Orientation = Orientation.Vertical,
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Stretch,
                Margin = new Thickness(24, 14, 24, 14)
            };

            _prevText = new TextBlock
            {
                FontFamily = fontStack,
                FontSize = 12,
                FontWeight = FontWeights.Normal,
                Foreground = new SolidColorBrush(Color.FromArgb(0x80, 0xFF, 0xFF, 0xFF)), // rgba(255,255,255,0.50)
                Opacity = 0.78,
                TextAlignment = TextAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis,
                TextWrapping = TextWrapping.NoWrap,
                Margin = new Thickness(0, 0, 0, 12),
                Visibility = Visibility.Collapsed
            };
            TextOptions.SetTextFormattingMode(_prevText, TextFormattingMode.Ideal);
            TextOptions.SetTextRenderingMode(_prevText, TextRenderingMode.ClearType);

            _activeTransform = new TranslateTransform(0, 0);
            _activeText = new TextBlock
            {
                FontFamily = fontStack,
                FontSize = 18,
                FontWeight = FontWeights.ExtraBold, // Bundled Inter-800.ttf
                Foreground = Brushes.White,
                TextAlignment = TextAlignment.Center,
                TextWrapping = TextWrapping.Wrap,
                LineStackingStrategy = LineStackingStrategy.BlockLineHeight,
                LineHeight = 26,
                Text = previewMode ? "And all those flames that burned before him" : "Preparing lyrics...",
                RenderTransform = _activeTransform,
                Effect = new DropShadowEffect
                {
                    Color = Colors.Black,
                    BlurRadius = 10,
                    ShadowDepth = 1,
                    Direction = 270,
                    Opacity = 0.45
                }
            };
            TextOptions.SetTextFormattingMode(_activeText, TextFormattingMode.Ideal);
            TextOptions.SetTextRenderingMode(_activeText, TextRenderingMode.ClearType);

            _transTransform = new TranslateTransform(0, 0);
            _transText = new TextBlock
            {
                FontFamily = fontStack,
                FontSize = 11.5,
                FontWeight = FontWeights.Medium, // Bundled Inter-500.ttf
                Foreground = new SolidColorBrush(Color.FromArgb(0xB8, 0xFF, 0xFF, 0xFF)),
                TextAlignment = TextAlignment.Center,
                TextWrapping = TextWrapping.Wrap,
                LineHeight = 16,
                RenderTransform = _transTransform
            };
            TextOptions.SetTextFormattingMode(_transText, TextFormattingMode.Ideal);
            TextOptions.SetTextRenderingMode(_transText, TextRenderingMode.ClearType);

            _transWrap = new Border
            {
                BorderBrush = new SolidColorBrush(Color.FromArgb(0x29, 0xFF, 0xFF, 0xFF)),
                BorderThickness = new Thickness(0, 1, 0, 0),
                Padding = new Thickness(0, 5, 0, 0),
                Margin = new Thickness(18, 6, 18, 0),
                HorizontalAlignment = HorizontalAlignment.Center,
                Child = _transText,
                Visibility = Visibility.Collapsed
            };

            _nextText = new TextBlock
            {
                FontFamily = fontStack,
                FontSize = 12,
                FontWeight = FontWeights.Normal,
                Foreground = new SolidColorBrush(Color.FromArgb(0x80, 0xFF, 0xFF, 0xFF)), // rgba(255,255,255,0.50)
                Opacity = 0.78,
                TextAlignment = TextAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis,
                TextWrapping = TextWrapping.NoWrap,
                Margin = new Thickness(0, 12, 0, 0),
                Visibility = Visibility.Collapsed
            };
            TextOptions.SetTextFormattingMode(_nextText, TextFormattingMode.Ideal);
            TextOptions.SetTextRenderingMode(_nextText, TextRenderingMode.ClearType);

            _lyricsStack.Children.Add(_prevText);
            _lyricsStack.Children.Add(_activeText);
            _lyricsStack.Children.Add(_transWrap);
            _lyricsStack.Children.Add(_nextText);
            rootGrid.Children.Add(_lyricsStack);

            // Add 8 invisible smooth resize hit-zones (Top, Bottom, Left, Right + 4 Corners)
            AddResizeHandles(rootGrid);

            // Subtle hover-only close button (above resize handles in z-order)
            _closeBtn = new Button
            {
                Content = "✕",
                Width = 22,
                Height = 22,
                HorizontalAlignment = HorizontalAlignment.Right,
                VerticalAlignment = VerticalAlignment.Top,
                Margin = new Thickness(0, 8, 8, 0),
                Foreground = new SolidColorBrush(Color.FromArgb(0xE6, 0xFF, 0xFF, 0xFF)),
                Background = new SolidColorBrush(Color.FromArgb(0x45, 0x00, 0x00, 0x00)),
                BorderBrush = new SolidColorBrush(Color.FromArgb(0x4D, 0xFF, 0xFF, 0xFF)),
                BorderThickness = new Thickness(1),
                FontSize = 10,
                FontWeight = FontWeights.SemiBold,
                Cursor = Cursors.Hand,
                Opacity = 0,
                Focusable = false,
                ToolTip = "Unpin lyrics (Esc)"
            };
            _closeBtn.Template = BuildRoundButtonTemplate();
            _closeBtn.Click += (s, e) => Close();
            rootGrid.Children.Add(_closeBtn);

            Content = glassSurface;

            // Drag anywhere on the body to move (pure BLURBEHIND never stutters or blinks!); double-click resets to 420x152
            MouseLeftButtonDown += (s, e) =>
            {
                if (_activeResizeEdge != ResizeEdge.None) return;
                if (e.ClickCount == 2)
                {
                    Width = 420;
                    Height = 152;
                    SaveBounds();
                    return;
                }
                if (e.ButtonState == MouseButtonState.Pressed)
                {
                    try { DragMove(); } catch { }
                }
            };

            MouseEnter += (s, e) => AnimateOpacity(_closeBtn, 0.9, 140);
            MouseLeave += (s, e) => AnimateOpacity(_closeBtn, 0.0, 180);

            KeyDown += (s, e) =>
            {
                if (e.Key == Key.Escape) Close();
            };

            SizeChanged += (s, e) => UpdateResponsiveLayout();
            LocationChanged += (s, e) => SaveBounds();
            Closing += (s, e) => SaveBounds();

            SourceInitialized += OnSourceInitialized;
            Loaded += (s, e) => EnablePureBlurBehind();

            if (previewMode)
            {
                ApplyState(new OverlayState
                {
                    prev = "But her boyfriend's like her dad, just like a dad",
                    active = "And all those flames that burned before him",
                    trans = "",
                    next = "Now he's gotta firefight, got cool the bad",
                    paused = false,
                    muted = false
                }, false);
            }
        }

        private void AddResizeHandles(Grid grid)
        {
            const double edge = 7;
            const double corner = 12;

            // 4 edges
            grid.Children.Add(CreateResizeHandle(ResizeEdge.Left, Cursors.SizeWE, edge, double.NaN, HorizontalAlignment.Left, VerticalAlignment.Stretch));
            grid.Children.Add(CreateResizeHandle(ResizeEdge.Right, Cursors.SizeWE, edge, double.NaN, HorizontalAlignment.Right, VerticalAlignment.Stretch));
            grid.Children.Add(CreateResizeHandle(ResizeEdge.Top, Cursors.SizeNS, double.NaN, edge, HorizontalAlignment.Stretch, VerticalAlignment.Top));
            grid.Children.Add(CreateResizeHandle(ResizeEdge.Bottom, Cursors.SizeNS, double.NaN, edge, HorizontalAlignment.Stretch, VerticalAlignment.Bottom));

            // 4 corners (on top of edges)
            grid.Children.Add(CreateResizeHandle(ResizeEdge.Top | ResizeEdge.Left, Cursors.SizeNWSE, corner, corner, HorizontalAlignment.Left, VerticalAlignment.Top));
            grid.Children.Add(CreateResizeHandle(ResizeEdge.Top | ResizeEdge.Right, Cursors.SizeNESW, corner, corner, HorizontalAlignment.Right, VerticalAlignment.Top));
            grid.Children.Add(CreateResizeHandle(ResizeEdge.Bottom | ResizeEdge.Left, Cursors.SizeNESW, corner, corner, HorizontalAlignment.Left, VerticalAlignment.Bottom));
            grid.Children.Add(CreateResizeHandle(ResizeEdge.Bottom | ResizeEdge.Right, Cursors.SizeNWSE, corner, corner, HorizontalAlignment.Right, VerticalAlignment.Bottom));
        }

        private Border CreateResizeHandle(ResizeEdge edge, Cursor cursor, double w, double h, HorizontalAlignment ha, VerticalAlignment va)
        {
            var handle = new Border
            {
                Background = Brushes.Transparent,
                Cursor = cursor,
                HorizontalAlignment = ha,
                VerticalAlignment = va
            };
            if (!double.IsNaN(w)) handle.Width = w;
            if (!double.IsNaN(h)) handle.Height = h;

            handle.MouseLeftButtonDown += (s, e) =>
            {
                _activeResizeEdge = edge;
                _resizeStartScreenDip = GetCursorPosDip();
                _resizeStartBounds = new Rect(Left, Top, ActualWidth > 0 ? ActualWidth : Width, ActualHeight > 0 ? ActualHeight : Height);
                handle.CaptureMouse();
                e.Handled = true;
            };

            handle.MouseMove += (s, e) =>
            {
                if (_activeResizeEdge != edge || !handle.IsMouseCaptured) return;
                Point cur = GetCursorPosDip();
                double dx = cur.X - _resizeStartScreenDip.X;
                double dy = cur.Y - _resizeStartScreenDip.Y;

                double newLeft = _resizeStartBounds.Left;
                double newTop = _resizeStartBounds.Top;
                double newWidth = _resizeStartBounds.Width;
                double newHeight = _resizeStartBounds.Height;

                if ((edge & ResizeEdge.Right) != 0)
                {
                    newWidth = Clamp(_resizeStartBounds.Width + dx, MinWidth, MaxWidth);
                }
                if ((edge & ResizeEdge.Bottom) != 0)
                {
                    newHeight = Clamp(_resizeStartBounds.Height + dy, MinHeight, MaxHeight);
                }
                if ((edge & ResizeEdge.Left) != 0)
                {
                    double clampedW = Clamp(_resizeStartBounds.Width - dx, MinWidth, MaxWidth);
                    newLeft = _resizeStartBounds.Right - clampedW;
                    newWidth = clampedW;
                }
                if ((edge & ResizeEdge.Top) != 0)
                {
                    double clampedH = Clamp(_resizeStartBounds.Height - dy, MinHeight, MaxHeight);
                    newTop = _resizeStartBounds.Bottom - clampedH;
                    newHeight = clampedH;
                }

                Left = newLeft;
                Top = newTop;
                Width = newWidth;
                Height = newHeight;
                e.Handled = true;
            };

            MouseButtonEventHandler endResize = (s, e) =>
            {
                if (_activeResizeEdge == edge)
                {
                    _activeResizeEdge = ResizeEdge.None;
                    handle.ReleaseMouseCapture();
                    SaveBounds();
                    e.Handled = true;
                }
            };
            handle.MouseLeftButtonUp += endResize;
            handle.LostMouseCapture += (s, e) =>
            {
                if (_activeResizeEdge == edge)
                {
                    _activeResizeEdge = ResizeEdge.None;
                    SaveBounds();
                }
            };

            return handle;
        }

        private Point GetCursorPosDip()
        {
            POINT pt;
            GetCursorPos(out pt);
            double dpiX = 1.0, dpiY = 1.0;
            var src = PresentationSource.FromVisual(this);
            if (src != null && src.CompositionTarget != null)
            {
                dpiX = src.CompositionTarget.TransformToDevice.M11;
                dpiY = src.CompositionTarget.TransformToDevice.M22;
            }
            return new Point(pt.X / dpiX, pt.Y / dpiY);
        }

        private static double Clamp(double val, double min, double max)
        {
            if (val < min) return min;
            if (val > max) return max;
            return val;
        }

        private static FontFamily LoadInterFontFamily()
        {
            try
            {
                string fontsDir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "fonts");
                if (Directory.Exists(fontsDir) && File.Exists(Path.Combine(fontsDir, "Inter-800.ttf")))
                {
                    string uriStr = new Uri(fontsDir.TrimEnd('\\') + "\\").AbsoluteUri;
                    return new FontFamily(new Uri(uriStr), "./#Inter");
                }
            }
            catch { }
            return new FontFamily("Segoe UI, sans-serif");
        }

        private static ControlTemplate BuildRoundButtonTemplate()
        {
            var template = new ControlTemplate(typeof(Button));
            var borderFactory = new FrameworkElementFactory(typeof(Border));
            borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(11));
            borderFactory.SetBinding(Border.BackgroundProperty, new System.Windows.Data.Binding("Background")
            {
                RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent)
            });
            borderFactory.SetBinding(Border.BorderBrushProperty, new System.Windows.Data.Binding("BorderBrush")
            {
                RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent)
            });
            borderFactory.SetBinding(Border.BorderThicknessProperty, new System.Windows.Data.Binding("BorderThickness")
            {
                RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent)
            });

            var presenterFactory = new FrameworkElementFactory(typeof(ContentPresenter));
            presenterFactory.SetValue(HorizontalAlignmentProperty, HorizontalAlignment.Center);
            presenterFactory.SetValue(VerticalAlignmentProperty, VerticalAlignment.Center);
            borderFactory.AppendChild(presenterFactory);

            template.VisualTree = borderFactory;
            return template;
        }

        private void EnablePureBlurBehind()
        {
            if (_hwnd == IntPtr.Zero) return;
            var accent = new AccentPolicy
            {
                AccentState = ACCENT_ENABLE_BLURBEHIND,
                AccentFlags = 0,
                GradientColor = 0,
                AnimationId = 0
            };
            int size = Marshal.SizeOf(accent);
            IntPtr ptr = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(accent, ptr, false);
                var data = new WindowCompositionAttributeData
                {
                    Attribute = WCA_ACCENT_POLICY,
                    SizeOfData = size,
                    Data = ptr
                };
                SetWindowCompositionAttribute(_hwnd, ref data);
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        private void OnSourceInitialized(object sender, EventArgs e)
        {
            var helper = new WindowInteropHelper(this);
            _hwnd = helper.Handle;
            if (_hwnd == IntPtr.Zero) return;

            // Native Windows 11 rounded clip (DWMWCP_ROUND = 8px) clips BOTH window & blur with zero square artifacts
            int corner = DWMWCP_ROUND;
            DwmSetWindowAttribute(_hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int));

            uint noBorder = DWMWA_COLOR_NONE;
            DwmSetWindowAttribute(_hwnd, DWMWA_BORDER_COLOR, ref noBorder, sizeof(uint));

            // Always-on pure DWM Gaussian blur behind our frosted glass veil
            EnablePureBlurBehind();

            UpdateResponsiveLayout();
        }

        private void UpdateResponsiveLayout()
        {
            double w = ActualWidth > 0 ? ActualWidth : Width;
            double h = ActualHeight > 0 ? ActualHeight : Height;

            // Default 420x152 -> active = 18px ExtraBold, prev/next = 12px Regular (1:1 with popup.css)
            double activeSize = Math.Max(14, Math.Min(26, Math.Min(w * 0.043, h * 0.12)));
            double subSize = Math.Max(11, Math.Min(15, Math.Min(w * 0.029, h * 0.082)));
            double transSize = Math.Max(11, Math.Min(16, Math.Min(w * 0.031, h * 0.092)));

            _activeText.FontSize = activeSize;
            _activeText.LineHeight = Math.Round(activeSize * 1.44);
            _prevText.FontSize = subSize;
            _nextText.FontSize = subSize;
            _transText.FontSize = transSize;
            _transText.LineHeight = Math.Round(transSize * 1.4);

            bool hasTrans = !string.IsNullOrEmpty(_transText.Text);

            if (h <= 84)
            {
                // Ultra-thin strip mode: single active lyric line
                _prevText.Visibility = Visibility.Collapsed;
                _transWrap.Visibility = Visibility.Collapsed;
                _nextText.Visibility = Visibility.Collapsed;
                _lyricsStack.Margin = new Thickness(18, 4, 18, 4);
            }
            else if (h <= 118)
            {
                // Compact mode: Active + Translation (or Active + Next)
                _prevText.Visibility = Visibility.Collapsed;
                _transWrap.Visibility = hasTrans ? Visibility.Visible : Visibility.Collapsed;
                _nextText.Visibility = (!hasTrans && _hasNextValue) ? Visibility.Visible : Visibility.Collapsed;
                _lyricsStack.Margin = new Thickness(20, 8, 20, 8);
            }
            else
            {
                // Full 1:1 floating panel lyrics card mode: Prev + Active (+ Trans) + Next
                _prevText.Visibility = (_hasPrevValue || !_isMuted) ? Visibility.Visible : Visibility.Collapsed;
                _transWrap.Visibility = hasTrans ? Visibility.Visible : Visibility.Collapsed;
                _nextText.Visibility = (_hasNextValue || !_isMuted) ? Visibility.Visible : Visibility.Collapsed;
                _lyricsStack.Margin = new Thickness(24, 14, 24, 14);
            }
        }

        public void ApplyState(OverlayState state, bool animate = true)
        {
            if (state == null) return;

            string prev = state.prev ?? "";
            string active = string.IsNullOrEmpty(state.active) ? "Play a song to display lyrics" : state.active;
            string trans = state.trans ?? "";
            string next = state.next ?? "";

            bool activeChanged = active != _lastActive;
            bool hadPrev = _lastActive != null;
            _lastActive = active;
            _isMuted = state.muted;
            _hasPrevValue = !string.IsNullOrEmpty(prev);
            _hasNextValue = !string.IsNullOrEmpty(next);

            _prevText.Text = _hasPrevValue ? prev : "...";
            _activeText.Text = active;
            _transText.Text = trans;
            _nextText.Text = _hasNextValue ? next : "...";

            if (state.muted)
            {
                _activeText.FontWeight = FontWeights.Medium;
                _activeText.Foreground = new SolidColorBrush(Color.FromArgb(0xA6, 0xFF, 0xFF, 0xFF));
            }
            else
            {
                _activeText.FontWeight = FontWeights.ExtraBold;
                _activeText.Foreground = Brushes.White;
            }

            _lyricsStack.Opacity = state.paused ? 0.78 : 1.0;

            UpdateResponsiveLayout();

            if (animate && hadPrev && activeChanged)
            {
                AnimateLyricIn();
            }
        }

        private void AnimateLyricIn()
        {
            var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
            var dur = TimeSpan.FromMilliseconds(220);

            _activeTransform.BeginAnimation(
                TranslateTransform.YProperty,
                new DoubleAnimation(5, 0, dur) { EasingFunction = ease }
            );
            _activeText.BeginAnimation(
                OpacityProperty,
                new DoubleAnimation(0.28, 1.0, dur) { EasingFunction = ease }
            );

            if (_transWrap.Visibility == Visibility.Visible)
            {
                _transTransform.BeginAnimation(
                    TranslateTransform.YProperty,
                    new DoubleAnimation(4, 0, dur) { EasingFunction = ease }
                );
                _transText.BeginAnimation(
                    OpacityProperty,
                    new DoubleAnimation(0.2, 1.0, dur) { EasingFunction = ease }
                );
            }
        }

        private static void AnimateOpacity(UIElement el, double to, int ms)
        {
            el.BeginAnimation(OpacityProperty, new DoubleAnimation(to, TimeSpan.FromMilliseconds(ms)));
        }

        private void LoadSavedBounds()
        {
            Width = 420;
            Height = 152;
            Left = Math.Max(24, SystemParameters.WorkArea.Right - Width - 28);
            Top = Math.Max(24, SystemParameters.WorkArea.Bottom - Height - 28);

            try
            {
                if (!File.Exists(_boundsPath)) return;
                string raw = File.ReadAllText(_boundsPath, Encoding.UTF8);
                var b = _json.Deserialize<SavedBounds>(raw);
                if (b == null) return;
                if (b.Width >= MinWidth && b.Width <= MaxWidth) Width = b.Width;
                if (b.Height >= MinHeight && b.Height <= MaxHeight) Height = b.Height;

                var wa = SystemParameters.VirtualScreenLeft;
                var wt = SystemParameters.VirtualScreenTop;
                var wr = wa + SystemParameters.VirtualScreenWidth;
                var wb = wt + SystemParameters.VirtualScreenHeight;
                if (b.Left >= wa - Width + 60 && b.Left <= wr - 60 &&
                    b.Top >= wt && b.Top <= wb - 40)
                {
                    Left = b.Left;
                    Top = b.Top;
                }
            }
            catch { }
        }

        private void SaveBounds()
        {
            if (double.IsNaN(Left) || double.IsNaN(Top) || ActualWidth <= 0 || ActualHeight <= 0) return;
            try
            {
                var b = new SavedBounds
                {
                    Left = Math.Round(Left),
                    Top = Math.Round(Top),
                    Width = Math.Round(ActualWidth),
                    Height = Math.Round(ActualHeight)
                };
                File.WriteAllText(_boundsPath, _json.Serialize(b), Encoding.UTF8);
            }
            catch { }
        }
    }

    public static class Program
    {
        private static readonly object _stdoutLock = new object();

        [STAThread]
        public static void Main(string[] args)
        {
            bool hasChromeOriginArg = false;
            bool explicitPreview = false;

            foreach (string a in args)
            {
                if (a != null && a.StartsWith("--preview", StringComparison.OrdinalIgnoreCase))
                {
                    explicitPreview = true;
                }
                if (a != null && a.StartsWith("chrome-extension://", StringComparison.OrdinalIgnoreCase))
                {
                    hasChromeOriginArg = true;
                }
            }

            // Double-clicking VireoOverlay.exe directly (no chrome-extension:// arg) opens Preview mode
            bool previewMode = explicitPreview || !hasChromeOriginArg;

            var app = new Application();
            var win = new LyricsOverlayWindow(previewMode);

            if (!previewMode)
            {
                var readerThread = new Thread(() => ReadNativeMessages(win))
                {
                    IsBackground = true
                };
                readerThread.Start();

                win.Closed += (s, e) =>
                {
                    SendNativeMessage("{\"type\":\"closed\"}");
                };

                SendNativeMessage("{\"type\":\"ready\"}");
            }

            app.Run(win);
        }

        private static void ReadNativeMessages(LyricsOverlayWindow win)
        {
            var serializer = new JavaScriptSerializer();
            Stream stdin = Console.OpenStandardInput();
            byte[] lenBuf = new byte[4];

            try
            {
                while (true)
                {
                    if (!ReadExact(stdin, lenBuf, 4)) break;
                    int msgLen = BitConverter.ToInt32(lenBuf, 0);
                    if (msgLen <= 0 || msgLen > 1024 * 1024) break;

                    byte[] msgBuf = new byte[msgLen];
                    if (!ReadExact(stdin, msgBuf, msgLen)) break;

                    string json = Encoding.UTF8.GetString(msgBuf);
                    var dict = serializer.Deserialize<Dictionary<string, object>>(json);
                    if (dict == null) continue;

                    string type = dict.ContainsKey("type") && dict["type"] != null ? dict["type"].ToString() : "";

                    if (type == "close")
                    {
                        win.Dispatcher.BeginInvoke(new Action(() => win.Close()));
                        break;
                    }
                    else if (type == "lyric")
                    {
                        var state = new OverlayState
                        {
                            prev = GetString(dict, "prev"),
                            active = GetString(dict, "active"),
                            trans = GetString(dict, "trans"),
                            next = GetString(dict, "next"),
                            paused = GetBool(dict, "paused"),
                            muted = GetBool(dict, "muted")
                        };
                        win.Dispatcher.BeginInvoke(new Action(() => win.ApplyState(state, true)));
                    }
                }
            }
            catch { }
            finally
            {
                // Chrome disconnected the native port -> close the overlay cleanly
                try
                {
                    win.Dispatcher.BeginInvoke(new Action(() => win.Close()));
                }
                catch { }
            }
        }

        private static string GetString(Dictionary<string, object> dict, string key)
        {
            if (dict.ContainsKey(key) && dict[key] != null) return dict[key].ToString();
            return "";
        }

        private static bool GetBool(Dictionary<string, object> dict, string key)
        {
            if (!dict.ContainsKey(key) || dict[key] == null) return false;
            bool b;
            return bool.TryParse(dict[key].ToString(), out b) && b;
        }

        private static bool ReadExact(Stream stream, byte[] buffer, int count)
        {
            int offset = 0;
            while (offset < count)
            {
                int read = stream.Read(buffer, offset, count - offset);
                if (read <= 0) return false;
                offset += read;
            }
            return true;
        }

        private static void SendNativeMessage(string json)
        {
            try
            {
                byte[] bytes = Encoding.UTF8.GetBytes(json);
                byte[] lenBytes = BitConverter.GetBytes(bytes.Length);
                lock (_stdoutLock)
                {
                    Stream stdout = Console.OpenStandardOutput();
                    stdout.Write(lenBytes, 0, 4);
                    stdout.Write(bytes, 0, bytes.Length);
                    stdout.Flush();
                }
            }
            catch { }
        }
    }
}
