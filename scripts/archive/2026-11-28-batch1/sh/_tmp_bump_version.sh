for d in /opt/light-erp-blue /opt/light-erp-green; do
  f="$d/public/js/_page_loader.js"
  old=$(grep -oE "BUILD_VERSION = 'v=[0-9]+'" "$f" | head -1)
  sed -i "s/BUILD_VERSION = 'v=201'/BUILD_VERSION = 'v=203'/" "$f"
  new=$(grep -oE "BUILD_VERSION = 'v=[0-9]+'" "$f" | head -1)
  echo "$(basename $d): $old -> $new"
done
echo DONE
