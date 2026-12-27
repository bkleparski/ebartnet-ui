# EBARTNET-UI

**Terminal dla macOS na Apple Silicon** · wydanie źródłowe **0.5.1.13** · [MIT](LICENSE)

W jednym oknie możesz podzielić terminal na panele, przejrzeć pliki projektu i otworzyć aplikację w przeglądarce. Obok widać obciążenie CPU i GPU, zużycie pamięci oraz ruch sieciowy. Powłokę obsługuje `node-pty`, a widok terminala `xterm.js` w Electronie.

[Strona projektu](https://ebartnet.pl/projects.html) · [Instalacja](#instalacja) · [Integracje](#integracje) · [Testy](#testy)

## Instalacja

Potrzebujesz Maca z Apple Silicon, narzędzi Xcode Command Line Tools, Git oraz Node.js z npm. Obsługiwane wersje Node.js to 22.x od 22.22.2, 24.x od 24.15.0 lub 26 i nowsze. Wydanie sprawdzono na Node.js 26.15.1.

```sh
git clone https://github.com/bkleparski/ebartnet-ui.git
cd ebartnet-ui
npm ci
npm start
```

Przy pierwszej instalacji npm pobiera Electron i buduje moduły natywne. Aplikację uruchom w sesji graficznej z dostępem do pęku kluczy macOS. W menu **+** otworzysz terminal (⌥⌘1), przeglądarkę (⌥⌘2) lub lokalny panel T3 Code (⌥⌘3).

Aby zbudować lokalny pakiet bez publikowania, uruchom `npm run dist -- --dir --publish never`. Wynik znajdziesz w `dist/mac-arm64/EBARTNET-UI.app`. To kompilacja lokalna z podpisem ad hoc. Repozytorium zawiera kod źródłowy, bez gotowego instalatora.

## Integracje

Terminal działa bez kont AI. Konfigurację usług dodajesz we własnym środowisku. Nie zapisuj w repozytorium kluczy, danych logowania ani profili użytkownika.

- **T3 Code** otwiera już uruchomioną usługę pod `http://127.0.0.1:3773/`. **OpenBot** korzysta ze strony `https://openbot.run/app`. Każdy panel ma osobną sesję.
- **Dyżur** domyślnie wskazuje `https://duty.invalid`. Aby połączyć własny panel, w lokalnej kopii ustaw stałą `origin` w `src/main/stage2/security.cjs` na zaufany adres HTTPS bez ścieżki i ukośnika na końcu. Nie zmieniaj reguł izolacji.
- **Zadania Windows** wymagają wpisu `Host windows-task.invalid` we własnym `~/.ssh/config` ze wskazaniem serwera, konta i klucza. Przed użyciem sprawdź tożsamość serwera. Bez konfiguracji adres przykładowy nie prowadzi do serwera.
- **Sieć i AI**. Widok sieci może sprawdzać publiczny adres IP przez `api.ipify.org`. Przeglądarka, dostawcy AI, narzędzia CLI i wyszukiwarka komunikują się z wybranymi usługami. Przed wysłaniem treści sprawdź, co przekazujesz dostawcy. Polecenia terminala działają z uprawnieniami Twojego konta.

## Testy

```sh
npm test
npm run test:shortcuts
npm run test:workspaces
npm run test:t3-panel
```

`npm test` uruchamia ESLint i testy jednostkowe. Pozostałe polecenia otwierają okna testowe w sesji graficznej macOS. Test paneli korzysta z lokalnych danych przykładowych. Scenariusze wymagające kont dostawców i prywatnych środowisk są poza tym zestawem.

## Licencja

Kod udostępniam na [licencji MIT](LICENSE). Informacje o czcionkach i ich licencjach są w [katalogu fontów](src/renderer/assets/fonts/README.md).
