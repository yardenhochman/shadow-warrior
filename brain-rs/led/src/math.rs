//! Deterministic float maths: the same bits on every target.
//!
//! `f32::exp`, `sin`, `cos`, `powf` and `f64::sin` call the platform's maths library: glibc on the
//! PC and the Pi (FMA or not, by CPU), a Rust port of musl in wasm. They round differently in rare
//! cases, and one LED byte off by one already breaks "a simulator frame is a brain frame". The
//! renderer therefore calls the pure-Rust `libm` crate on every target through [`DetMath`]
//! (ADR 0005); `architecture_tests::led_crate_is_a_pure_renderer` forbids the std calls here.
pub trait DetMath: Sized {
    fn exp_d(self) -> Self;
    fn sin_d(self) -> Self;
    fn cos_d(self) -> Self;
    fn powf_d(self, y: Self) -> Self;
}

impl DetMath for f32 {
    fn exp_d(self) -> f32 {
        libm::expf(self)
    }
    fn sin_d(self) -> f32 {
        libm::sinf(self)
    }
    fn cos_d(self) -> f32 {
        libm::cosf(self)
    }
    fn powf_d(self, y: f32) -> f32 {
        libm::powf(self, y)
    }
}

impl DetMath for f64 {
    fn exp_d(self) -> f64 {
        libm::exp(self)
    }
    fn sin_d(self) -> f64 {
        libm::sin(self)
    }
    fn cos_d(self) -> f64 {
        libm::cos(self)
    }
    fn powf_d(self, y: f64) -> f64 {
        libm::pow(self, y)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agrees_with_std_to_a_few_ulps() {
        for i in -2000..2000 {
            let x = i as f32 * 0.0137;
            assert!((x.exp_d() - x.exp()).abs() <= x.exp() * 4e-7, "exp {x}");
            assert!((x.sin_d() - x.sin()).abs() <= 4e-7, "sin {x}");
            assert!((x.cos_d() - x.cos()).abs() <= 4e-7, "cos {x}");
            let y = (x as f64 * 37.1).sin_d();
            assert!((y - (x as f64 * 37.1).sin()).abs() < 1e-15);
        }
        assert!((0.72f32.powf_d(0.5) - 0.72f32.powf(0.5)).abs() < 1e-7);
    }
}
