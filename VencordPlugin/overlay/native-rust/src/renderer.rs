//! Direct3D 11 + DXGI Composition SwapChain + DirectComposition + Direct2D + DirectWrite renderer.
//! Renders the frosted-glass surface, bundled Inter typography, active-line drop shadow,
//! bilingual translation divider, and hover-only close button at native Per-Monitor DPI.

use std::mem::{size_of, ManuallyDrop};
use std::path::PathBuf;

use windows::core::{implement, w, GUID, HSTRING, IUnknown, Interface, Result, HRESULT, PCWSTR};
use windows::Foundation::Numerics::{Matrix3x2, Vector2};
use windows::Foundation::{IPropertyValue, PropertyValue};
use windows::Graphics::Effects::{
    IGraphicsEffect, IGraphicsEffectSource, IGraphicsEffectSource_Impl, IGraphicsEffect_Impl,
};
use windows::System::DispatcherQueueController;
use windows::UI::Composition::Desktop::DesktopWindowTarget;
use windows::UI::Composition::{
    CompositionBrush, CompositionEffectSourceParameter, CompositionRoundedRectangleGeometry,
    CompositionStretch, Compositor, ContainerVisual, SpriteVisual,
};
use windows::Win32::Foundation::{BOOL, E_INVALIDARG, E_NOTIMPL, FALSE, HMODULE, HWND};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_COLOR_F, D2D1_COMPOSITE_MODE_SOURCE_OVER,
    D2D1_GRADIENT_STOP, D2D1_PIXEL_FORMAT, D2D_POINT_2F, D2D_RECT_F, D2D_SIZE_U,
};
use windows::Win32::Graphics::Direct2D::{
    CLSID_D2D1GaussianBlur, CLSID_D2D1Saturation, CLSID_D2D1Shadow, D2D1CreateFactory,
    ID2D1Bitmap1, ID2D1Device, ID2D1DeviceContext, ID2D1Effect, ID2D1Factory1, ID2D1Image,
    ID2D1LinearGradientBrush, ID2D1RenderTarget, ID2D1SolidColorBrush,
    D2D1_ANTIALIAS_MODE_PER_PRIMITIVE, D2D1_BITMAP_OPTIONS_CANNOT_DRAW, D2D1_BITMAP_OPTIONS_TARGET,
    D2D1_BITMAP_PROPERTIES1, D2D1_DEVICE_CONTEXT_OPTIONS_NONE,
    D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT, D2D1_ELLIPSE, D2D1_EXTEND_MODE_CLAMP,
    D2D1_FACTORY_TYPE_SINGLE_THREADED, D2D1_GAMMA_2_2, D2D1_INTERPOLATION_MODE_LINEAR,
    D2D1_LAYER_OPTIONS1_NONE, D2D1_LAYER_PARAMETERS1, D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES,
    D2D1_PROPERTY_TYPE_ENUM, D2D1_PROPERTY_TYPE_FLOAT, D2D1_PROPERTY_TYPE_VECTOR4,
    D2D1_ROUNDED_RECT, D2D1_SHADOW_OPTIMIZATION_BALANCED,
    D2D1_SHADOW_PROP_BLUR_STANDARD_DEVIATION, D2D1_SHADOW_PROP_COLOR,
    D2D1_SHADOW_PROP_OPTIMIZATION, D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE,
};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP, D3D_FEATURE_LEVEL_10_0,
    D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::DirectWrite::{
    DWriteCreateFactory, IDWriteFactory, IDWriteFactory5, IDWriteFontCollection,
    IDWriteTextFormat, IDWriteTextLayout, DWRITE_FACTORY_TYPE_SHARED,
    DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT,
    DWRITE_FONT_WEIGHT_EXTRA_BOLD, DWRITE_FONT_WEIGHT_MEDIUM, DWRITE_FONT_WEIGHT_NORMAL,
    DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_LINE_SPACING_METHOD_UNIFORM,
    DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
    DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_TEXT_METRICS, DWRITE_TRIMMING,
    DWRITE_TRIMMING_GRANULARITY_CHARACTER, DWRITE_WORD_WRAPPING_NO_WRAP,
    DWRITE_WORD_WRAPPING_WRAP,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_UNKNOWN,
    DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIDevice, IDXGIFactory2, IDXGISurface, IDXGISwapChain1, DXGI_PRESENT,
    DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1, DXGI_SWAP_CHAIN_FLAG,
    DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_USAGE_RENDER_TARGET_OUTPUT,
};
use windows::Win32::System::WinRT::Composition::{ICompositorDesktopInterop, ICompositorInterop};
use windows::Win32::System::WinRT::Graphics::Direct2D::{
    IGraphicsEffectD2D1Interop, IGraphicsEffectD2D1Interop_Impl, GRAPHICS_EFFECT_PROPERTY_MAPPING,
};
use windows::Win32::System::WinRT::{
    CreateDispatcherQueueController, DispatcherQueueOptions, DQTAT_COM_NONE, DQTYPE_THREAD_CURRENT,
};

use crate::state::{OverlayState, CLOSE_BTN_MARGIN_DIP, CLOSE_BTN_SIZE_DIP, CORNER_RADIUS_DIP};

const D2DERR_RECREATE_TARGET: HRESULT = HRESULT(0x8899_000C_u32 as i32);
const DXGI_ERROR_DEVICE_REMOVED: HRESULT = HRESULT(0x887A_0005_u32 as i32);
const DXGI_ERROR_DEVICE_RESET: HRESULT = HRESULT(0x887A_0007_u32 as i32);

const IDENTITY: Matrix3x2 = Matrix3x2 {
    M11: 1.0,
    M12: 0.0,
    M21: 0.0,
    M22: 1.0,
    M31: 0.0,
    M32: 0.0,
};

const TRANSPARENT: D2D1_COLOR_F = D2D1_COLOR_F {
    r: 0.0,
    g: 0.0,
    b: 0.0,
    a: 0.0,
};

#[inline]
fn argb(a: u8, r: u8, g: u8, b: u8) -> D2D1_COLOR_F {
    D2D1_COLOR_F {
        r: (r as f32) / 255.0,
        g: (g as f32) / 255.0,
        b: (b as f32) / 255.0,
        a: (a as f32) / 255.0,
    }
}

#[inline]
fn argb_scaled(a: u8, r: u8, g: u8, b: u8, opacity_mul: f32) -> D2D1_COLOR_F {
    D2D1_COLOR_F {
        r: (r as f32) / 255.0,
        g: (g as f32) / 255.0,
        b: (b as f32) / 255.0,
        a: ((a as f32) / 255.0 * opacity_mul).clamp(0.0, 1.0),
    }
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

struct FontResources {
    dwrite_factory: IDWriteFactory,
    custom_collection: Option<IDWriteFontCollection>,
    use_inter: bool,
}

impl FontResources {
    fn new() -> Result<Self> {
        unsafe {
            // Try IDWriteFactory5 first so we can load bundled Inter TTF files from `<exe_dir>\fonts\`.
            if let Ok(factory5) = DWriteCreateFactory::<IDWriteFactory5>(DWRITE_FACTORY_TYPE_SHARED)
            {
                let dwrite_factory: IDWriteFactory = factory5.cast()?;
                let custom_collection = Self::try_load_bundled_inter(&factory5);
                let use_inter = custom_collection.is_some();
                return Ok(Self {
                    dwrite_factory,
                    custom_collection,
                    use_inter,
                });
            }

            let dwrite_factory: IDWriteFactory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)?;
            Ok(Self {
                dwrite_factory,
                custom_collection: None,
                use_inter: false,
            })
        }
    }

    unsafe fn try_load_bundled_inter(factory5: &IDWriteFactory5) -> Option<IDWriteFontCollection> {
        let exe_path = std::env::current_exe().ok()?;
        let fonts_dir: PathBuf = exe_path.parent()?.join("fonts");
        if !fonts_dir.is_dir() {
            return None;
        }

        let builder = factory5.CreateFontSetBuilder().ok()?;
        let mut loaded_any = false;
        for file_name in ["Inter-400.ttf", "Inter-500.ttf", "Inter-800.ttf"] {
            let full_path = fonts_dir.join(file_name);
            if !full_path.is_file() {
                continue;
            }
            let Some(path_str) = full_path.to_str() else {
                continue;
            };
            let wide = to_wide_null(path_str);
            if let Ok(font_file) =
                factory5.CreateFontFileReference(PCWSTR(wide.as_ptr()), None)
            {
                if builder.AddFontFile(&font_file).is_ok() {
                    loaded_any = true;
                }
            }
        }

        if !loaded_any {
            return None;
        }

        let font_set = builder.CreateFontSet().ok()?;
        let collection1 = factory5.CreateFontCollectionFromFontSet(&font_set).ok()?;
        let collection: IDWriteFontCollection = collection1.cast().ok()?;

        let mut idx = 0u32;
        let mut exists = BOOL(0);
        if collection
            .FindFamilyName(w!("Inter"), &mut idx, &mut exists)
            .is_ok()
            && exists.as_bool()
        {
            Some(collection)
        } else {
            None
        }
    }

    fn create_lyrics_format(
        &self,
        weight: DWRITE_FONT_WEIGHT,
        size: f32,
        wrap: bool,
        line_height: Option<f32>,
    ) -> Result<IDWriteTextFormat> {
        unsafe {
            let family = if self.use_inter {
                w!("Inter")
            } else {
                w!("Segoe UI")
            };
            let collection = if self.use_inter {
                self.custom_collection.as_ref()
            } else {
                None
            };

            let fmt = self.dwrite_factory.CreateTextFormat(
                family,
                collection,
                weight,
                DWRITE_FONT_STYLE_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL,
                size,
                w!("en-us"),
            )?;

            fmt.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER)?;
            fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR)?;

            if wrap {
                fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_WRAP)?;
            } else {
                fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
                let ellipsis = self.dwrite_factory.CreateEllipsisTrimmingSign(&fmt)?;
                let trimming = DWRITE_TRIMMING {
                    granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER,
                    delimiter: 0,
                    delimiterCount: 0,
                };
                fmt.SetTrimming(&trimming, &ellipsis)?;
            }

            if let Some(lh) = line_height {
                fmt.SetLineSpacing(DWRITE_LINE_SPACING_METHOD_UNIFORM, lh, lh * 0.8)?;
            }

            Ok(fmt)
        }
    }

    fn create_close_glyph_format(&self) -> Result<IDWriteTextFormat> {
        unsafe {
            let fmt = self.dwrite_factory.CreateTextFormat(
                w!("Segoe UI"),
                None,
                DWRITE_FONT_WEIGHT_SEMI_BOLD,
                DWRITE_FONT_STYLE_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL,
                10.0,
                w!("en-us"),
            )?;
            fmt.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER)?;
            fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
            fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
            Ok(fmt)
        }
    }

    fn create_layout(
        &self,
        text: &str,
        fmt: &IDWriteTextFormat,
        max_w: f32,
        max_h: f32,
    ) -> Result<(IDWriteTextLayout, DWRITE_TEXT_METRICS)> {
        unsafe {
            let utf16: Vec<u16> = text.encode_utf16().collect();
            let layout = self.dwrite_factory.CreateTextLayout(
                &utf16,
                fmt,
                max_w.max(1.0),
                max_h.max(1.0),
            )?;
            let mut metrics = DWRITE_TEXT_METRICS::default();
            layout.GetMetrics(&mut metrics)?;
            Ok((layout, metrics))
        }
    }
}

#[implement(IGraphicsEffect, IGraphicsEffectSource, IGraphicsEffectD2D1Interop)]
struct GaussianBlurEffectDesc {
    source: IGraphicsEffectSource,
    std_dev: f32,
}

impl IGraphicsEffectSource_Impl for GaussianBlurEffectDesc_Impl {}

impl IGraphicsEffect_Impl for GaussianBlurEffectDesc_Impl {
    fn Name(&self) -> Result<HSTRING> {
        Ok(HSTRING::from("GaussianBlur"))
    }
    fn SetName(&self, _name: &HSTRING) -> Result<()> {
        Ok(())
    }
}

impl IGraphicsEffectD2D1Interop_Impl for GaussianBlurEffectDesc_Impl {
    fn GetEffectId(&self) -> Result<GUID> {
        Ok(CLSID_D2D1GaussianBlur)
    }
    fn GetNamedPropertyMapping(
        &self,
        _name: &PCWSTR,
        _index: *mut u32,
        _mapping: *mut GRAPHICS_EFFECT_PROPERTY_MAPPING,
    ) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn GetPropertyCount(&self) -> Result<u32> {
        Ok(3)
    }
    fn GetProperty(&self, index: u32) -> Result<IPropertyValue> {
        match index {
            // D2D1_GAUSSIANBLUR_PROP_STANDARD_DEVIATION
            0 => PropertyValue::CreateSingle(self.std_dev)?.cast(),
            // D2D1_GAUSSIANBLUR_PROP_OPTIMIZATION = BALANCED (1)
            1 => PropertyValue::CreateUInt32(1)?.cast(),
            // D2D1_GAUSSIANBLUR_PROP_BORDER_MODE = HARD (1) to prevent edge vignette bleed
            2 => PropertyValue::CreateUInt32(1)?.cast(),
            _ => Err(E_INVALIDARG.into()),
        }
    }
    fn GetSource(&self, index: u32) -> Result<IGraphicsEffectSource> {
        if index == 0 {
            Ok(self.source.clone())
        } else {
            Err(E_INVALIDARG.into())
        }
    }
    fn GetSourceCount(&self) -> Result<u32> {
        Ok(1)
    }
}

#[implement(IGraphicsEffect, IGraphicsEffectSource, IGraphicsEffectD2D1Interop)]
struct SaturationEffectDesc {
    source: IGraphicsEffectSource,
    saturation: f32,
}

impl IGraphicsEffectSource_Impl for SaturationEffectDesc_Impl {}

impl IGraphicsEffect_Impl for SaturationEffectDesc_Impl {
    fn Name(&self) -> Result<HSTRING> {
        Ok(HSTRING::from("Saturation"))
    }
    fn SetName(&self, _name: &HSTRING) -> Result<()> {
        Ok(())
    }
}

impl IGraphicsEffectD2D1Interop_Impl for SaturationEffectDesc_Impl {
    fn GetEffectId(&self) -> Result<GUID> {
        Ok(CLSID_D2D1Saturation)
    }
    fn GetNamedPropertyMapping(
        &self,
        _name: &PCWSTR,
        _index: *mut u32,
        _mapping: *mut GRAPHICS_EFFECT_PROPERTY_MAPPING,
    ) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn GetPropertyCount(&self) -> Result<u32> {
        Ok(1)
    }
    fn GetProperty(&self, index: u32) -> Result<IPropertyValue> {
        match index {
            // D2D1_SATURATION_PROP_SATURATION (1.6 = CSS saturate(160%))
            0 => PropertyValue::CreateSingle(self.saturation)?.cast(),
            _ => Err(E_INVALIDARG.into()),
        }
    }
    fn GetSource(&self, index: u32) -> Result<IGraphicsEffectSource> {
        if index == 0 {
            Ok(self.source.clone())
        } else {
            Err(E_INVALIDARG.into())
        }
    }
    fn GetSourceCount(&self) -> Result<u32> {
        Ok(1)
    }
}

fn create_backdrop_blur_brush(compositor: &Compositor, dpi: u32) -> Result<CompositionBrush> {
    let scale = (dpi.max(48) as f32) / 96.0;
    let source_param = CompositionEffectSourceParameter::Create(&HSTRING::from("backdrop"))?;
    let source_iface: IGraphicsEffectSource = source_param.cast()?;

    // Match floating panel CSS `backdrop-filter: blur(24px) saturate(160%)`
    let blur_effect: IGraphicsEffectSource = GaussianBlurEffectDesc {
        source: source_iface,
        std_dev: 20.0 * scale,
    }
    .into();

    let sat_effect: IGraphicsEffect = SaturationEffectDesc {
        source: blur_effect,
        saturation: 1.6,
    }
    .into();

    let factory = compositor.CreateEffectFactory(&sat_effect)?;
    let effect_brush = factory.CreateBrush()?;
    let host_backdrop = compositor.CreateHostBackdropBrush()?;
    effect_brush.SetSourceParameter(&HSTRING::from("backdrop"), &host_backdrop)?;
    effect_brush.cast()
}

struct DeviceResources {
    _d3d_device: ID3D11Device,
    swap_chain: IDXGISwapChain1,
    _d2d_factory: ID2D1Factory1,
    _d2d_device: ID2D1Device,
    d2d_context: ID2D1DeviceContext,
    _dispatcher_queue: Option<DispatcherQueueController>,
    compositor: Compositor,
    _desktop_target: DesktopWindowTarget,
    root_visual: ContainerVisual,
    backdrop_visual: SpriteVisual,
    backdrop_clip_geom: CompositionRoundedRectangleGeometry,
    content_visual: SpriteVisual,
    target_bitmap: Option<ID2D1Bitmap1>,
    shadow_bitmap: Option<ID2D1Bitmap1>,
    shadow_effect: Option<ID2D1Effect>,
    solid_brush: ID2D1SolidColorBrush,
    close_glyph_format: IDWriteTextFormat,
    width_px: u32,
    height_px: u32,
    dpi: u32,
}

impl DeviceResources {
    fn new(
        hwnd: HWND,
        width_px: u32,
        height_px: u32,
        dpi: u32,
        fonts: &FontResources,
    ) -> Result<Self> {
        unsafe {
            let width_px = width_px.max(1);
            let height_px = height_px.max(1);

            let d3d_device = Self::create_d3d_device()?;
            let dxgi_device: IDXGIDevice = d3d_device.cast()?;
            let adapter = dxgi_device.GetAdapter()?;
            let dxgi_factory: IDXGIFactory2 = adapter.GetParent()?;

            let swap_desc = DXGI_SWAP_CHAIN_DESC1 {
                Width: width_px,
                Height: height_px,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                Stereo: FALSE,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                BufferCount: 2,
                Scaling: DXGI_SCALING_STRETCH,
                SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
                AlphaMode: DXGI_ALPHA_MODE_PREMULTIPLIED,
                Flags: 0,
            };

            let d3d_unk: IUnknown = d3d_device.cast()?;
            let swap_chain = dxgi_factory.CreateSwapChainForComposition(&d3d_unk, &swap_desc, None)?;

            let d2d_factory: ID2D1Factory1 =
                D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)?;
            let d2d_device = d2d_factory.CreateDevice(&dxgi_device)?;
            let d2d_context = d2d_device.CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE)?;
            d2d_context.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
            d2d_context.SetDpi(dpi as f32, dpi as f32);

            // Windows.UI.Composition requires a DispatcherQueue on the current thread.
            let dq_opts = DispatcherQueueOptions {
                dwSize: size_of::<DispatcherQueueOptions>() as u32,
                threadType: DQTYPE_THREAD_CURRENT,
                apartmentType: DQTAT_COM_NONE,
            };
            let dispatcher_queue = CreateDispatcherQueueController(dq_opts).ok();

            let compositor = Compositor::new()?;
            let desktop_interop: ICompositorDesktopInterop = compositor.cast()?;
            let desktop_target = desktop_interop.CreateDesktopWindowTarget(hwnd, true)?;

            let size_vec = Vector2 {
                X: width_px as f32,
                Y: height_px as f32,
            };
            let scale = (dpi.max(48) as f32) / 96.0;
            let r_px = (CORNER_RADIUS_DIP * scale).min((width_px.min(height_px) as f32) * 0.5);

            let root_visual = compositor.CreateContainerVisual()?;
            root_visual.SetSize(size_vec)?;

            // Layer 1: Anti-aliased 18px rounded HostBackdropBrush blur + saturate (zero corner shadow/leak).
            let backdrop_visual = compositor.CreateSpriteVisual()?;
            backdrop_visual.SetSize(size_vec)?;
            if let Ok(blur_brush) = create_backdrop_blur_brush(&compositor, dpi) {
                backdrop_visual.SetBrush(&blur_brush)?;
            }
            let backdrop_clip_geom = compositor.CreateRoundedRectangleGeometry()?;
            backdrop_clip_geom.SetSize(size_vec)?;
            backdrop_clip_geom.SetCornerRadius(Vector2 { X: r_px, Y: r_px })?;
            let backdrop_clip = compositor.CreateGeometricClipWithGeometry(&backdrop_clip_geom)?;
            backdrop_visual.SetClip(&backdrop_clip)?;

            // Layer 2: D2D swapchain surface (glass fill, 18px gradient border, lyrics, close button).
            let comp_interop: ICompositorInterop = compositor.cast()?;
            let sc_unk: IUnknown = swap_chain.cast()?;
            let surface = comp_interop.CreateCompositionSurfaceForSwapChain(&sc_unk)?;
            let surface_brush = compositor.CreateSurfaceBrushWithSurface(&surface)?;
            surface_brush.SetStretch(CompositionStretch::Fill)?;

            let content_visual = compositor.CreateSpriteVisual()?;
            content_visual.SetSize(size_vec)?;
            content_visual.SetBrush(&surface_brush)?;

            let children = root_visual.Children()?;
            children.InsertAtTop(&backdrop_visual)?;
            children.InsertAtTop(&content_visual)?;
            desktop_target.SetRoot(&root_visual)?;

            let solid_brush = d2d_context.CreateSolidColorBrush(&argb(0xFF, 0xFF, 0xFF, 0xFF), None)?;
            let shadow_effect = Self::create_shadow_effect(&d2d_context).ok();
            let close_glyph_format = fonts.create_close_glyph_format()?;

            let mut dev = Self {
                _d3d_device: d3d_device,
                swap_chain,
                _d2d_factory: d2d_factory,
                _d2d_device: d2d_device,
                d2d_context,
                _dispatcher_queue: dispatcher_queue,
                compositor,
                _desktop_target: desktop_target,
                root_visual,
                backdrop_visual,
                backdrop_clip_geom,
                content_visual,
                target_bitmap: None,
                shadow_bitmap: None,
                shadow_effect,
                solid_brush,
                close_glyph_format,
                width_px,
                height_px,
                dpi,
            };

            dev.bind_back_buffer()?;
            Ok(dev)
        }
    }

    unsafe fn create_d3d_device() -> Result<ID3D11Device> {
        let levels = [
            D3D_FEATURE_LEVEL_11_1,
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
            D3D_FEATURE_LEVEL_10_0,
        ];
        for driver in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
            let mut device: Option<ID3D11Device> = None;
            if D3D11CreateDevice(
                None,
                driver,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                None,
            )
            .is_ok()
            {
                if let Some(dev) = device {
                    return Ok(dev);
                }
            }
        }
        // Retry once to propagate the underlying HRESULT error cleanly.
        let mut device: Option<ID3D11Device> = None;
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_WARP,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            Some(&levels),
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )?;
        device.ok_or_else(windows::core::Error::from_win32)
    }

    unsafe fn create_shadow_effect(ctx: &ID2D1DeviceContext) -> Result<ID2D1Effect> {
        let effect = ctx.CreateEffect(&CLSID_D2D1Shadow)?;
        // WPF BlurRadius = 10 -> Gaussian standard deviation ≈ 10 / 3 = 3.333 DIPs.
        let std_dev: f32 = 10.0 / 3.0;
        effect.SetValue(
            D2D1_SHADOW_PROP_BLUR_STANDARD_DEVIATION.0 as u32,
            D2D1_PROPERTY_TYPE_FLOAT,
            &std_dev.to_ne_bytes(),
        )?;

        // Black shadow with 0.45 opacity (matches WPF DropShadowEffect Opacity = 0.45).
        let mut color_bytes = [0u8; 16];
        color_bytes[0..4].copy_from_slice(&0.0_f32.to_ne_bytes());
        color_bytes[4..8].copy_from_slice(&0.0_f32.to_ne_bytes());
        color_bytes[8..12].copy_from_slice(&0.0_f32.to_ne_bytes());
        color_bytes[12..16].copy_from_slice(&0.45_f32.to_ne_bytes());
        effect.SetValue(
            D2D1_SHADOW_PROP_COLOR.0 as u32,
            D2D1_PROPERTY_TYPE_VECTOR4,
            &color_bytes,
        )?;

        let opt = D2D1_SHADOW_OPTIMIZATION_BALANCED.0 as u32;
        effect.SetValue(
            D2D1_SHADOW_PROP_OPTIMIZATION.0 as u32,
            D2D1_PROPERTY_TYPE_ENUM,
            &opt.to_ne_bytes(),
        )?;
        Ok(effect)
    }

    unsafe fn bind_back_buffer(&mut self) -> Result<()> {
        let back_buffer: IDXGISurface = self.swap_chain.GetBuffer(0)?;
        let bitmap_props = D2D1_BITMAP_PROPERTIES1 {
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: self.dpi as f32,
            dpiY: self.dpi as f32,
            bitmapOptions: D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
            colorContext: ManuallyDrop::new(None),
        };

        let target = self
            .d2d_context
            .CreateBitmapFromDxgiSurface(&back_buffer, Some(&bitmap_props))?;
        let target_img: ID2D1Image = target.cast()?;
        self.d2d_context.SetTarget(&target_img);
        self.target_bitmap = Some(target);
        Ok(())
    }

    unsafe fn ensure_shadow_bitmap(&mut self) -> Result<ID2D1Bitmap1> {
        if let Some(bmp) = &self.shadow_bitmap {
            let sz = bmp.GetPixelSize();
            if sz.width == self.width_px && sz.height == self.height_px {
                return Ok(bmp.clone());
            }
        }

        let props = D2D1_BITMAP_PROPERTIES1 {
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: self.dpi as f32,
            dpiY: self.dpi as f32,
            bitmapOptions: D2D1_BITMAP_OPTIONS_TARGET,
            colorContext: ManuallyDrop::new(None),
        };
        let bmp = self.d2d_context.CreateBitmap(
            D2D_SIZE_U {
                width: self.width_px.max(1),
                height: self.height_px.max(1),
            },
            None,
            0,
            &props,
        )?;
        self.shadow_bitmap = Some(bmp.clone());
        Ok(bmp)
    }

    unsafe fn resize(&mut self, width_px: u32, height_px: u32, dpi: u32) -> Result<()> {
        let width_px = width_px.max(1);
        let height_px = height_px.max(1);

        if width_px == self.width_px && height_px == self.height_px && dpi == self.dpi {
            return Ok(());
        }

        let dpi_changed = dpi != self.dpi;
        self.width_px = width_px;
        self.height_px = height_px;
        self.dpi = dpi;

        self.d2d_context.SetTarget(None);
        self.target_bitmap = None;
        self.shadow_bitmap = None;

        self.swap_chain.ResizeBuffers(
            0,
            width_px,
            height_px,
            DXGI_FORMAT_UNKNOWN,
            DXGI_SWAP_CHAIN_FLAG(0),
        )?;

        let size_vec = Vector2 {
            X: width_px as f32,
            Y: height_px as f32,
        };
        let scale = (dpi.max(48) as f32) / 96.0;
        let r_px = (CORNER_RADIUS_DIP * scale).min((width_px.min(height_px) as f32) * 0.5);
        let _ = self.root_visual.SetSize(size_vec);
        let _ = self.backdrop_visual.SetSize(size_vec);
        let _ = self.content_visual.SetSize(size_vec);
        let _ = self.backdrop_clip_geom.SetSize(size_vec);
        let _ = self
            .backdrop_clip_geom
            .SetCornerRadius(Vector2 { X: r_px, Y: r_px });
        if dpi_changed {
            if let Ok(blur_brush) = create_backdrop_blur_brush(&self.compositor, dpi) {
                let _ = self.backdrop_visual.SetBrush(&blur_brush);
            }
        }

        self.d2d_context.SetDpi(dpi as f32, dpi as f32);
        self.bind_back_buffer()?;
        Ok(())
    }

    unsafe fn create_linear_gradient(
        &self,
        start: D2D_POINT_2F,
        end: D2D_POINT_2F,
        stops: &[D2D1_GRADIENT_STOP],
    ) -> Result<ID2D1LinearGradientBrush> {
        let rt: &ID2D1RenderTarget = &self.d2d_context;
        let stop_collection =
            rt.CreateGradientStopCollection(stops, D2D1_GAMMA_2_2, D2D1_EXTEND_MODE_CLAMP)?;
        let props = D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES {
            startPoint: start,
            endPoint: end,
        };
        rt.CreateLinearGradientBrush(&props, None, &stop_collection)
    }
}

pub struct OverlayRenderer {
    hwnd: HWND,
    fonts: FontResources,
    device: Option<DeviceResources>,
    width_px: u32,
    height_px: u32,
    dpi: u32,
}

impl OverlayRenderer {
    pub fn new(hwnd: HWND, width_px: u32, height_px: u32, dpi: u32) -> Result<Self> {
        let fonts = FontResources::new()?;
        let device = DeviceResources::new(hwnd, width_px, height_px, dpi, &fonts)?;
        Ok(Self {
            hwnd,
            fonts,
            device: Some(device),
            width_px: width_px.max(1),
            height_px: height_px.max(1),
            dpi: dpi.max(48),
        })
    }

    pub fn resize(&mut self, width_px: u32, height_px: u32, dpi: u32) {
        self.width_px = width_px.max(1);
        self.height_px = height_px.max(1);
        self.dpi = dpi.max(48);

        if let Some(dev) = &mut self.device {
            let res = unsafe { dev.resize(self.width_px, self.height_px, self.dpi) };
            if res.is_err() {
                self.device = None;
            }
        }
    }

    pub fn render(&mut self, state: &OverlayState) {
        for _attempt in 0..2 {
            if self.device.is_none() {
                match DeviceResources::new(
                    self.hwnd,
                    self.width_px,
                    self.height_px,
                    self.dpi,
                    &self.fonts,
                ) {
                    Ok(dev) => self.device = Some(dev),
                    Err(_) => return,
                }
            }

            let needs_recreate = match self.render_frame(state) {
                Ok(()) => false,
                Err(err) => {
                    let code = err.code();
                    code == D2DERR_RECREATE_TARGET
                        || code == DXGI_ERROR_DEVICE_REMOVED
                        || code == DXGI_ERROR_DEVICE_RESET
                }
            };

            if !needs_recreate {
                return;
            }

            // Device lost or reset: drop and recreate on the next iteration.
            self.device = None;
        }
    }

    fn render_frame(&mut self, state: &OverlayState) -> Result<()> {
        let dev = match &mut self.device {
            Some(d) => d,
            None => return Ok(()),
        };

        let scale = (dev.dpi as f32) / 96.0;
        let w = (dev.width_px as f32) / scale;
        let h = (dev.height_px as f32) / scale;
        let metrics = state.compute_layout(w, h);

        let stack_left = 1.0 + metrics.margin_left;
        let avail_w = (w - 2.0 - metrics.margin_left - metrics.margin_right).max(20.0);
        let trans_max_w = (avail_w - 36.0).max(20.0);

        // Build DirectWrite layouts up front so we can vertically center the entire stack accurately.
        let prev_layout = if metrics.show_prev {
            let fmt = self.fonts.create_lyrics_format(
                DWRITE_FONT_WEIGHT_NORMAL,
                metrics.sub_font_size,
                false,
                None,
            )?;
            Some(self.fonts.create_layout(
                &state.prev_text,
                &fmt,
                avail_w,
                metrics.sub_font_size * 2.0,
            )?)
        } else {
            None
        };

        let active_weight = if state.muted {
            DWRITE_FONT_WEIGHT_MEDIUM
        } else {
            DWRITE_FONT_WEIGHT_EXTRA_BOLD
        };
        let active_fmt = self.fonts.create_lyrics_format(
            active_weight,
            metrics.active_font_size,
            true,
            Some(metrics.active_line_height),
        )?;
        let (active_layout, active_metrics) =
            self.fonts
                .create_layout(&state.active_text, &active_fmt, avail_w, h.max(64.0))?;

        let trans_layout = if metrics.show_trans {
            let fmt = self.fonts.create_lyrics_format(
                DWRITE_FONT_WEIGHT_MEDIUM,
                metrics.trans_font_size,
                true,
                Some(metrics.trans_line_height),
            )?;
            Some(self.fonts.create_layout(
                &state.trans_text,
                &fmt,
                trans_max_w,
                h.max(64.0),
            )?)
        } else {
            None
        };

        let next_layout = if metrics.show_next {
            let fmt = self.fonts.create_lyrics_format(
                DWRITE_FONT_WEIGHT_NORMAL,
                metrics.sub_font_size,
                false,
                None,
            )?;
            Some(self.fonts.create_layout(
                &state.next_text,
                &fmt,
                avail_w,
                metrics.sub_font_size * 2.0,
            )?)
        } else {
            None
        };

        // Compute total stack height matching WPF StackPanel layout.
        let mut total_h = 0.0_f32;
        if let Some((_, m)) = &prev_layout {
            total_h += m.height + 12.0;
        }
        total_h += active_metrics.height;
        if let Some((_, m)) = &trans_layout {
            total_h += 6.0 + 1.0 + 5.0 + m.height;
        }
        if let Some((_, m)) = &next_layout {
            total_h += 12.0 + m.height;
        }

        let inner_top = 1.0 + metrics.margin_top;
        let inner_bottom = h - 1.0 - metrics.margin_bottom;
        let inner_h = (inner_bottom - inner_top).max(0.0);
        let mut cur_y = inner_top + (inner_h - total_h) * 0.5;

        let prev_y = cur_y;
        if let Some((_, m)) = &prev_layout {
            cur_y += m.height + 12.0;
        }

        let active_y = cur_y;
        cur_y += active_metrics.height;

        let trans_block_top = cur_y;
        if let Some((_, m)) = &trans_layout {
            cur_y += 6.0 + 1.0 + 5.0 + m.height;
        }

        let next_y = cur_y + 12.0;

        unsafe {
            // Pass 1: Render active text into cached offscreen bitmap so CLSID_D2D1Shadow can blur it.
            // (SetTarget must only be called outside BeginDraw/EndDraw.)
            let shadow_bmp = if dev.shadow_effect.is_some() {
                let bmp = dev.ensure_shadow_bitmap()?;
                let bmp_img: ID2D1Image = bmp.cast()?;
                dev.d2d_context.SetTarget(&bmp_img);
                dev.d2d_context.BeginDraw();
                dev.d2d_context.SetTransform(&IDENTITY);
                dev.d2d_context.Clear(Some(&TRANSPARENT));

                let shadow_mask_alpha = if state.muted { 0xA6 } else { 0xFF };
                dev.solid_brush.SetColor(&argb_scaled(
                    shadow_mask_alpha,
                    0xFF,
                    0xFF,
                    0xFF,
                    state.active_opacity,
                ));
                dev.d2d_context.DrawTextLayout(
                    D2D_POINT_2F {
                        x: stack_left,
                        y: active_y + state.active_translate_y,
                    },
                    &active_layout,
                    &dev.solid_brush,
                    D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
                );
                dev.d2d_context.EndDraw(None, None)?;
                Some(bmp)
            } else {
                None
            };

            // Pass 2: Main composition swap-chain back buffer.
            let Some(target) = dev.target_bitmap.clone() else {
                return Ok(());
            };
            let target_img: ID2D1Image = target.cast()?;
            dev.d2d_context.SetTarget(&target_img);

            dev.d2d_context.BeginDraw();
            dev.d2d_context.SetTransform(&IDENTITY);
            dev.d2d_context.Clear(Some(&TRANSPARENT));

            // 1. Frosted-glass surface fill + 1px gradient border matching floating panel (18px radius).
            let radius = (CORNER_RADIUS_DIP - 0.5)
                .min((w - 1.0) * 0.5)
                .min((h - 1.0) * 0.5)
                .max(0.0);
            let glass_rr = D2D1_ROUNDED_RECT {
                rect: D2D_RECT_F {
                    left: 0.5,
                    top: 0.5,
                    right: (w - 0.5).max(0.5),
                    bottom: (h - 0.5).max(0.5),
                },
                radiusX: radius,
                radiusY: radius,
            };

            let bg_stops = [
                D2D1_GRADIENT_STOP {
                    position: 0.0,
                    color: argb(0x24, 0xFF, 0xFF, 0xFF),
                },
                D2D1_GRADIENT_STOP {
                    position: 1.0,
                    color: argb(0x1C, 0xFF, 0xFF, 0xFF),
                },
            ];
            let bg_brush = dev.create_linear_gradient(
                D2D_POINT_2F { x: 0.0, y: 0.0 },
                D2D_POINT_2F { x: 0.0, y: h },
                &bg_stops,
            )?;
            dev.d2d_context.FillRoundedRectangle(&glass_rr, &bg_brush);

            let border_stops = [
                D2D1_GRADIENT_STOP {
                    position: 0.0,
                    color: argb(0x6B, 0xFF, 0xFF, 0xFF),
                },
                D2D1_GRADIENT_STOP {
                    position: 1.0,
                    color: argb(0x3D, 0xFF, 0xFF, 0xFF),
                },
            ];
            let border_brush = dev.create_linear_gradient(
                D2D_POINT_2F { x: 0.0, y: 0.0 },
                D2D_POINT_2F { x: 0.0, y: h },
                &border_stops,
            )?;
            dev.d2d_context
                .DrawRoundedRectangle(&glass_rr, &border_brush, 1.0, None);

            // 2. Top inner specular highlight along flat top edge inside the 18px corners.
            let hl_inset = CORNER_RADIUS_DIP.max(13.0);
            if w > hl_inset * 2.0 + 4.0 {
                let hl_left = hl_inset;
                let hl_right = w - hl_inset;
                let hl_rect = D2D_RECT_F {
                    left: hl_left,
                    top: 1.0,
                    right: hl_right,
                    bottom: 2.0,
                };
                let hl_stops = [
                    D2D1_GRADIENT_STOP {
                        position: 0.0,
                        color: argb(0x00, 0xFF, 0xFF, 0xFF),
                    },
                    D2D1_GRADIENT_STOP {
                        position: 0.5,
                        color: argb(0x47, 0xFF, 0xFF, 0xFF),
                    },
                    D2D1_GRADIENT_STOP {
                        position: 1.0,
                        color: argb(0x00, 0xFF, 0xFF, 0xFF),
                    },
                ];
                let hl_brush = dev.create_linear_gradient(
                    D2D_POINT_2F {
                        x: hl_left,
                        y: 1.5,
                    },
                    D2D_POINT_2F {
                        x: hl_right,
                        y: 1.5,
                    },
                    &hl_stops,
                )?;
                dev.d2d_context.FillRectangle(&hl_rect, &hl_brush);
            }

            // 3. Lyrics stack (clipped inside 1px glass border; dimmed to 0.78 when paused).
            let inner_clip = D2D_RECT_F {
                left: 1.0,
                top: 1.0,
                right: (w - 1.0).max(1.0),
                bottom: (h - 1.0).max(1.0),
            };
            dev.d2d_context
                .PushAxisAlignedClip(&inner_clip, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);

            let stack_opacity = state.stack_opacity();
            let pushed_layer = stack_opacity < 0.999;
            if pushed_layer {
                let layer_params = D2D1_LAYER_PARAMETERS1 {
                    contentBounds: inner_clip,
                    geometricMask: ManuallyDrop::new(None),
                    maskAntialiasMode: D2D1_ANTIALIAS_MODE_PER_PRIMITIVE,
                    maskTransform: IDENTITY,
                    opacity: stack_opacity,
                    opacityBrush: ManuallyDrop::new(None),
                    layerOptions: D2D1_LAYER_OPTIONS1_NONE,
                };
                dev.d2d_context.PushLayer(&layer_params, None);
            }

            // Previous lyric line (alpha 0x80 * 0.78 ≈ 0.3915).
            if let Some((layout, _)) = &prev_layout {
                dev.solid_brush
                    .SetColor(&argb_scaled(0x80, 0xFF, 0xFF, 0xFF, 0.78));
                dev.d2d_context.DrawTextLayout(
                    D2D_POINT_2F {
                        x: stack_left,
                        y: prev_y,
                    },
                    layout,
                    &dev.solid_brush,
                    D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
                );
            }

            // Active lyric drop shadow (offset 0, +1 DIP; blur radius 10; opacity 0.45).
            if let (Some(effect), Some(bmp)) = (&dev.shadow_effect, &shadow_bmp) {
                let bmp_img: ID2D1Image = bmp.cast()?;
                effect.SetInput(0, &bmp_img, true);
                if let Ok(shadow_out) = effect.GetOutput() {
                    dev.d2d_context.DrawImage(
                        &shadow_out,
                        Some(&D2D_POINT_2F { x: 0.0, y: 1.0 }),
                        None,
                        D2D1_INTERPOLATION_MODE_LINEAR,
                        D2D1_COMPOSITE_MODE_SOURCE_OVER,
                    );
                }
            }

            // Active lyric line.
            let active_color = if state.muted {
                argb_scaled(0xA6, 0xFF, 0xFF, 0xFF, state.active_opacity)
            } else {
                argb_scaled(0xFF, 0xFF, 0xFF, 0xFF, state.active_opacity)
            };
            dev.solid_brush.SetColor(&active_color);
            dev.d2d_context.DrawTextLayout(
                D2D_POINT_2F {
                    x: stack_left,
                    y: active_y + state.active_translate_y,
                },
                &active_layout,
                &dev.solid_brush,
                D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
            );

            // Translation container: 1px centered top border + text (§5.4).
            if let Some((layout, tm)) = &trans_layout {
                let border_w = tm.width.min(trans_max_w).max(0.0);
                let border_y = trans_block_top + 6.0;
                if border_w > 0.5 {
                    let border_left = stack_left + (avail_w - border_w) * 0.5;
                    dev.solid_brush.SetColor(&argb(0x29, 0xFF, 0xFF, 0xFF));
                    let divider = D2D_RECT_F {
                        left: border_left,
                        top: border_y,
                        right: border_left + border_w,
                        bottom: border_y + 1.0,
                    };
                    dev.d2d_context.FillRectangle(&divider, &dev.solid_brush);
                }

                dev.solid_brush
                    .SetColor(&argb_scaled(0xB8, 0xFF, 0xFF, 0xFF, state.trans_opacity));
                dev.d2d_context.DrawTextLayout(
                    D2D_POINT_2F {
                        x: stack_left + 18.0,
                        y: border_y + 1.0 + 5.0 + state.trans_translate_y,
                    },
                    layout,
                    &dev.solid_brush,
                    D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
                );
            }

            // Next lyric line (alpha 0x80 * 0.78 ≈ 0.3915).
            if let Some((layout, _)) = &next_layout {
                dev.solid_brush
                    .SetColor(&argb_scaled(0x80, 0xFF, 0xFF, 0xFF, 0.78));
                dev.d2d_context.DrawTextLayout(
                    D2D_POINT_2F {
                        x: stack_left,
                        y: next_y,
                    },
                    layout,
                    &dev.solid_brush,
                    D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
                );
            }

            if pushed_layer {
                dev.d2d_context.PopLayer();
            }
            dev.d2d_context.PopAxisAlignedClip();

            // 4. Hover-only close button (22x22 circle at top-right, margin 8 inside 1px border -> 9 DIP inset).
            if state.close_opacity > 0.001 {
                let op = state.close_opacity.clamp(0.0, 1.0);
                let btn_right = w - CLOSE_BTN_MARGIN_DIP;
                let btn_left = btn_right - CLOSE_BTN_SIZE_DIP;
                let btn_top = CLOSE_BTN_MARGIN_DIP;
                let btn_bottom = btn_top + CLOSE_BTN_SIZE_DIP;
                let center = D2D_POINT_2F {
                    x: (btn_left + btn_right) * 0.5,
                    y: (btn_top + btn_bottom) * 0.5,
                };
                let ellipse = D2D1_ELLIPSE {
                    point: center,
                    radiusX: (CLOSE_BTN_SIZE_DIP * 0.5) - 0.5,
                    radiusY: (CLOSE_BTN_SIZE_DIP * 0.5) - 0.5,
                };

                dev.solid_brush
                    .SetColor(&argb_scaled(0x45, 0x00, 0x00, 0x00, op));
                dev.d2d_context.FillEllipse(&ellipse, &dev.solid_brush);

                dev.solid_brush
                    .SetColor(&argb_scaled(0x4D, 0xFF, 0xFF, 0xFF, op));
                dev.d2d_context
                    .DrawEllipse(&ellipse, &dev.solid_brush, 1.0, None);

                let close_utf16: [u16; 1] = [0x2715]; // "✕"
                let close_rect = D2D_RECT_F {
                    left: btn_left,
                    top: btn_top,
                    right: btn_right,
                    bottom: btn_bottom,
                };
                dev.solid_brush
                    .SetColor(&argb_scaled(0xE6, 0xFF, 0xFF, 0xFF, op));
                dev.d2d_context.DrawText(
                    &close_utf16,
                    &dev.close_glyph_format,
                    &close_rect,
                    &dev.solid_brush,
                    D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
                    windows::Win32::Graphics::DirectWrite::DWRITE_MEASURING_MODE_NATURAL,
                );
            }

            dev.d2d_context.EndDraw(None, None)?;

            let present_hr = dev.swap_chain.Present(1, DXGI_PRESENT(0));
            if present_hr.is_err() {
                return Err(windows::core::Error::from(present_hr));
            }
        }

        Ok(())
    }
}
