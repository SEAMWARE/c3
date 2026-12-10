#
# c3.rb - the Homebrew formula of c³. This repository is its tap (INSTALL.md):
#
#   brew tap seamware/c3 https://github.com/SEAMWARE/c3
#   brew install seamware/c3/c3            the release: c3 v0.10.0, the cor-libs coraine 0.10.0 tagged
#   brew install --HEAD seamware/c3/c3     c3's main, with the cor-libs' main
#
# Built on the Mac from the sources: c3, corMcp (AI Assist's tool server) and the eight
# cor-libs they link.
#
# Copyright 2026 Seamware
# SPDX-License-Identifier: Apache-2.0
#
class C3 < Formula
  include Language::Python::Virtualenv

  desc "Coraine Control Center - compile, configure and connect NGSI-LD brokers, with AI Assist"
  homepage "https://github.com/SEAMWARE/c3"
  license "Apache-2.0"

  COR_LIBS = %w[corBase corAlloc corLog corTree corJson corArgs corHttp corRest].freeze
  COR_LIB_BRANCHES = {}.freeze                          # a repo's branch other than main (c3's CI tests with it)

  #
  # The release: c3's tag; the cor-libs at the tag coraine's release put on them (the commits coraine
  # 0.10.0 was built from); corMcp, not part of coraine, at the commit this c3 release was tested with
  #
  stable do
    url "https://github.com/SEAMWARE/c3.git", tag: "v0.10.0"

    COR_LIBS.each do |repo|
      resource repo do
        url "https://github.com/SEAMWARE-cor/#{repo}.git", tag: "v0.10.0"
      end
    end

    resource "corMcp" do
      url "https://github.com/SEAMWARE-cor/corMcp.git", revision: "19cb21d2676807ee510dff5c3d95b8101a1698bd"
    end
  end

  head do
    url "https://github.com/SEAMWARE/c3.git", branch: "main"

    (COR_LIBS + ["corMcp"]).each do |repo|
      resource repo do
        url "https://github.com/SEAMWARE-cor/#{repo}.git", branch: COR_LIB_BRANCHES.fetch(repo, "main")
      end
    end
  end

  depends_on "openssl@3"
  depends_on "python@3.13"                              # Migrate's readers (coraine's tools/migrate), with pymongo

  resource "dnspython" do                               # 2.8.0: 2.9's build backend (uv_build) needs Rust from source
    url "https://files.pythonhosted.org/packages/8c/8b/57666417c0f90f08bcafa776861060426765fdb422eb10212086fb811d26/dnspython-2.8.0.tar.gz"
    sha256 "181d3c6996452cb1189c4046c61599b84a5a86e099562ffde77d26984ff26d0f"
  end

  resource "pymongo" do
    url "https://files.pythonhosted.org/packages/2f/f6/2b2ec725f2c31e9267b3c0c7a0e79ab0070a04bca24819bf50e61334a244/pymongo-4.20.2.tar.gz"
    sha256 "b6407c115176d9aef64594630b8f79ea10d8a272dc2df586b158534d7e152e16"
  end

  def install
    libs = buildpath/"cor"
    ssl  = Formula["openssl@3"].opt_prefix

    COR_LIBS.each do |lib|
      resource(lib).stage(libs/lib)
      system "make", "-C", libs/lib, "BUILD=release", "COR_HTTP_SERVER=builtin",
             "EXTRA_CFLAGS=-I#{ssl}/include -Wno-nonportable-include-path", "lib#{lib}.a"
    end

    system "make", "COR_LIBS=#{libs}", "C3_CLONES=", "OPENSSL=#{ssl}", "c3"

    resource("corMcp").stage(buildpath/"corMcp")
    system "make", "-C", buildpath/"corMcp", "COR_LIBS=#{libs}", "OPENSSL=#{ssl}"

    bin.install "c3", buildpath/"corMcp/corMcp"
    (share/"c3").install "www"

    # Migrate's python: c3 takes <prefix>/libexec/venv/bin/python3 before the python3 in $PATH
    venv = virtualenv_create(libexec/"venv", "python3.13")
    venv.pip_install resources.select { |r| %w[dnspython pymongo].include?(r.name) }
  end

  def caveats
    <<~EOS
      c3 opens its window in Google Chrome when it is installed, else in your default browser.
      AI Assist runs Claude Code on your own login, with corMcp (installed with c3) as its tool server:
        install Claude Code and log in (https://claude.com/claude-code), then start c3 as  C3_DEV=1 c3
      Its instructions and knowledge: a clone of SEAMWARE-cor/coraine-assistant in ~/git/coraine-assistant
        (or C3_ASSIST_DIR=<the clone>).
      Migrate (from Orion / Orion-LD) uses coraine's readers from a coraine clone (Compile's Source), with
        c3's own Python and pymongo; for an Orion-LD history also:  #{libexec}/venv/bin/pip install "psycopg[binary]"
    EOS
  end

  test do
    port = free_port
    pid  = spawn bin/"c3", "--port", port.to_s, "--no-browser", "--config", testpath/"c3.json"
    sleep 2
    assert_match "<html", shell_output("curl -s http://127.0.0.1:#{port}/")
    assert_match(/^c3 \d+\.\d+\.\d+/, shell_output("#{bin}/c3 --version"))
    assert_match "corMcp", shell_output("#{bin}/corMcp --broker http://127.0.0.1:1 < /dev/null 2>&1", 0)
    system libexec/"venv/bin/python3", "-c", "import pymongo"
  ensure
    Process.kill("TERM", pid) if pid
  end
end
