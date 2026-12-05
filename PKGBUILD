# Maintainer: Lolka LLC <support@lolka.app>
# Contributor: Mikhail Velichko <efklid@gmail.com>

pkgname=lolka-x-bin
pkgver=2.0.48
pkgrel=1
pkgdesc='Native desktop client for lolka.app - chat and voice with friends'
arch=('x86_64')
url='https://lolka.app'
license=('LicenseRef-LolkaX')
depends=(
  'glibc'
  'gcc-libs'
  'glib2'
  'dbus'
  'fontconfig'
  'krb5'
  'libssl.so=3-64'
  'libpulse'
  'libpipewire'
  'xdg-utils'
  'mesa'
  'libxtst'
  'libxrandr'
  'libxcomposite'
  'libxdamage'
  'xcb-util-cursor'
  'xcb-util-wm'
  'xcb-util-keysyms'
  'libxkbcommon-x11'
  'hicolor-icon-theme'
  'libva'
)
optdepends=(
  'intel-media-driver: hardware video encoding/decoding (VAAPI) on Intel'
  'libva-intel-driver: hardware video encoding (VAAPI) on Intel up to Haswell'
  'nvidia-utils: hardware video encoding (NVENC) on NVIDIA'
  'gtk3: native GTK dialogs and theme'
)
provides=('lolka-x=2.0.48')
conflicts=('lolka-x')
options=('!strip' '!debug')
source=(
  'lolka-x-2.0.48-x86_64.pkg.tar.zst::https://cdn.lolka.app/desktop/linux/2.0.48/lolka-x-bin-2.0.48-1-x86_64.pkg.tar.zst'
  'patch-lolkax.py'
)
noextract=('lolka-x-2.0.48-x86_64.pkg.tar.zst')
sha512sums=(
  '18b96a41b53d9b17b23399f5a32d6154548d2c4a06743388ca6c6a5e8a7900fe71a3a370654ab036c6f111c2a0665acdc67e14f5f82cecd7960a4b7f963d038d'
  'ba37d89f8f030fdfbb1ab7b4c6f083b8d16f4880b258c4c3fe795a1322d42514b49cfa9018aea49db62d5b9c68a6899b41f56cfaf62cb6997ef8f105f3fd9eff'
)

package() {
  bsdtar -xpf "${srcdir}/lolka-x-2.0.48-x86_64.pkg.tar.zst" -C "${pkgdir}" \
    --exclude='.BUILDINFO' --exclude='.MTREE' --exclude='.PKGINFO' --exclude='.INSTALL' --exclude='.CHANGELOG'
  # Встроить sigScan-патч premium-flags в бинарник пакета — иначе слетает при переустановке.
  python3 "${srcdir}/patch-lolkax.py" "${pkgdir}/opt/lolka-x/bin/lolka-x"
}
