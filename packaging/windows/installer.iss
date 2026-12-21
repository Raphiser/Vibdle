#ifndef Edition
  #define Edition "Local"
#endif
#if Edition == "API"
  ; Reuse the original identity so upgrades keep the existing installation.
  #define AppIdentity "Vibdle.Cloud"
  #define InstallFolder "Vibdle API"
  #define LaunchArgs "api ui --open"
  #define GuideSource "quick-start.api.ko.txt"
#elif Edition == "Local"
  ; Preserve the original Local identity and location for in-place upgrades.
  #define AppIdentity "Raphiser.Vibdle.Local"
  #define InstallFolder "Vibdle"
  #define LaunchArgs "local ui --open"
  #define GuideSource "quick-start.ko.txt"
#else
  #error Unknown edition
#endif
#define ProductName "Vibdle " + Edition

[Setup]
AppId={#AppIdentity}
AppName={#ProductName}
AppVersion={#AppVersion}
AppVerName=Vibdle by Raphiser · {#Edition} {#AppVersion}
AppPublisher=Raphiser
VersionInfoCompany=Raphiser
VersionInfoDescription=Vibdle by Raphiser · {#Edition}
DefaultDirName={localappdata}\Programs\{#InstallFolder}
DefaultGroupName={#ProductName}
UsePreviousGroup=no
UsePreviousAppDir=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0
OutputBaseFilename=Vibdle-{#Edition}-Windows-x64-Setup
SetupIconFile=vibdle.ico
UninstallDisplayIcon={app}\vibdle.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "korean"; MessagesFile: "compiler:Languages\Korean.isl"

[CustomMessages]
english.LaunchVibdle=Open {#ProductName}
korean.LaunchVibdle={#ProductName} 열기
english.VibdleGuide={#ProductName} quick start
korean.VibdleGuide={#ProductName} 사용 안내

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#EnginePath}"; DestDir: "{app}"; DestName: "vibdle.exe"; Flags: ignoreversion
Source: "vibdle.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#GuideSource}"; DestDir: "{app}"; DestName: "quick-start.ko.txt"; Flags: ignoreversion
Source: "..\..\PRIVACY.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\LICENSE"; DestDir: "{app}"; DestName: "LICENSE.txt"; Flags: ignoreversion
Source: "..\..\skills\vibdle-core\PSTACK-LICENSE.txt"; DestDir: "{app}\licenses"; Flags: ignoreversion
Source: "..\..\ui\vendor\*-LICENSE.txt"; DestDir: "{app}\licenses"; Flags: ignoreversion
Source: "..\..\ui\lucide-LICENSE.txt"; DestDir: "{app}\licenses"; Flags: ignoreversion
Source: "{#NoticeDirectory}\THIRD-PARTY-NOTICES.txt"; DestDir: "{app}\licenses"; Flags: ignoreversion
Source: "{#NoticeDirectory}\RUST-STANDARD-LIBRARY-COPYRIGHT.html"; DestDir: "{app}\licenses"; Flags: ignoreversion

[InstallDelete]
#if Edition == "API"
Type: files; Name: "{userprograms}\Vibdle Cloud\Vibdle Cloud.lnk"
Type: files; Name: "{userprograms}\Vibdle Cloud\Vibdle Cloud quick start.lnk"
Type: files; Name: "{userprograms}\Vibdle Cloud\Vibdle Cloud 사용 안내.lnk"
Type: dirifempty; Name: "{userprograms}\Vibdle Cloud"
Type: files; Name: "{userdesktop}\Vibdle Cloud.lnk"
#elif Edition == "Local"
Type: files; Name: "{userprograms}\Vibdle\Vibdle.lnk"
Type: files; Name: "{userprograms}\Vibdle\Vibdle quick start.lnk"
Type: files; Name: "{userprograms}\Vibdle\Vibdle 사용 안내.lnk"
Type: dirifempty; Name: "{userprograms}\Vibdle"
Type: files; Name: "{userdesktop}\Vibdle.lnk"
#endif

[Icons]
Name: "{group}\{#ProductName}"; Filename: "{app}\vibdle.exe"; Parameters: "{#LaunchArgs}"; WorkingDir: "{app}"; IconFilename: "{app}\vibdle.ico"
Name: "{group}\{cm:VibdleGuide}"; Filename: "{app}\quick-start.ko.txt"
Name: "{userdesktop}\{#ProductName}"; Filename: "{app}\vibdle.exe"; Parameters: "{#LaunchArgs}"; WorkingDir: "{app}"; IconFilename: "{app}\vibdle.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\vibdle.exe"; Parameters: "{#LaunchArgs}"; WorkingDir: "{app}"; Description: "{cm:LaunchVibdle}"; Flags: nowait postinstall skipifsilent
